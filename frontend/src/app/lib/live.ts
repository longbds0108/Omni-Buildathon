/**
 * Live data source: reads the deployed contracts on Base Sepolia and Reactive Lasna (or the local anvil pair) and
 * rebuilds the state shape every page uses.
 * - Runs are joined by oracle version + origin tx hash: PriceUpdated (Base) → RepayRequested (Lasna) → AutoRepaid or
 *   CallbackSkipped (Base), for the focused borrower (the connected wallet or a demo loan).
 * - Every open loan in the vault is read too, for liquidations and the protected/unprotected comparison.
 * - Every callback transaction becomes a latency sample: callback block time minus price block time, same chain.
 */
import { createPublicClient, defineChain, http, type Address, type Hex, type PublicClient } from "viem";
import { erc20Abi, FEED_ROUND_BASE, feedAbi, oracleAbi, reactiveAbi, SKIP_CHECK_INDEX, SKIP_REASONS, vaultAbi } from "./abis";
import { fmtCol, fmtMusd, fmtPrice } from "./format";
import type { ChainKey, Manifest } from "./manifest";
import { collateralValueE6, DEMO_TRIGGER_E6, LIQ_BPS, ratioBps, targetDebtE6 } from "./math";
import type { AccountRow, Check, Liquidation, LogEvent, LoopSample, Position, Run, RunStatus, SimState, TxRef } from "./sim";

export interface SourceStatus {
  kind: "local" | "testnet";
  syncing: boolean;
  error?: string;
  syncedAt?: number;
  baseHead?: number;
  lasnaHead?: number;
}

type DecodedLog = {
  address: Address;
  eventName: string;
  args: Record<string, unknown>;
  transactionHash: Hex;
  blockNumber: bigint;
  logIndex: number;
};

type RawPosition = { collateral: bigint; debt: bigint; reserve: bigint; triggerPriceE6: bigint; maxRepayAmount: bigint; configVersion: bigint; open: boolean; enabled: boolean };

const CHECKS: [string, string][] = [
  ["Sender is the Base Sepolia callback proxy", "msg.sender matched the immutable proxy address"],
  ["Injected sender is ReactiveRepay", "first payload argument matched the Lasna contract"],
  ["Position is open", "borrower has an open position"],
  ["Protection is enabled", "rule is on"],
  ["Price is fresh", "under 15 minutes old"],
  ["Price is at or under the vault trigger", "within the vault's trigger"],
  ["Callback carries the newest oracle version", "latest version"],
  ["Not paid yet for this borrower and version", "first callback for this version"],
  ["Version is newer than the last configuration", "newer than the last rule change"],
  ["Repay amount is above zero", "debt above the 150% target and reserve available"],
];

const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as const;

export function chainOf(c: Manifest["base"] | Manifest["lasna"], symbol: string) {
  return defineChain({
    id: c.chainId,
    name: c.name,
    nativeCurrency: { name: symbol, symbol, decimals: 18 },
    rpcUrls: { default: { http: [c.rpc] } },
    blockExplorers: c.explorer ? { default: { name: "Explorer", url: c.explorer } } : undefined,
    contracts: c.chainId === 84532 ? { multicall3: { address: MULTICALL3 } } : undefined,
  });
}

const eventsOf = (abi: readonly { type: string }[]) => abi.filter((x) => x.type === "event");
const lc = (s: string) => s.toLowerCase();
const ref = (l: DecodedLog, ts: number): TxRef => ({ tx: l.transactionHash, block: Number(l.blockNumber), ts });
const before = (a: DecodedLog, b: DecodedLog) => a.blockNumber < b.blockNumber || (a.blockNumber === b.blockNumber && a.logIndex < b.logIndex);

function formatField(key: string, v: unknown): string {
  if (typeof v === "bigint") {
    const k = key.toLowerCase();
    if (k.includes("price") || k.includes("trigger")) return fmtPrice(v);
    if (k.startsWith("collateral")) return `${fmtCol(v)} mCOL`;
    if (/amount|debt|reserve|liquidity/.test(k)) return `${fmtMusd(v)} mUSD`;
    if (k.includes("version")) return v >= FEED_ROUND_BASE ? `Chainlink round ${v & (FEED_ROUND_BASE - 1n)}` : `v${v}`;
    return v.toString();
  }
  if (key === "reason" && typeof v === "number") return SKIP_REASONS[v] ?? String(v);
  if (key === "source" && typeof v === "number") return ["Chainlink ETH/USD", "stress test", "owner reset"][v] ?? String(v);
  return String(v);
}

export class LiveSource {
  readonly m: Manifest;
  readonly base: PublicClient;
  readonly lasna: PublicClient;
  state: SimState;
  private listeners = new Set<() => void>();
  private baseLogs: DecodedLog[] = [];
  private lasnaLogs: DecodedLog[] = [];
  private nextBase: bigint;
  private nextLasna: bigint;
  private times = new Map<string, number>();
  private focus: Address;
  private oracleOwner: string | null = null;
  private busy = false;
  private again = false;
  // eth_getLogs block ranges. Base Sepolia makes a block every ~0.2 s, so wide ranges matter: publicnode accepts
  // 50,000 blocks, the official sepolia.base.org only 200. Lasna takes 20,000+. A refused range halves the chunk.
  private chunkBase: bigint;
  private chunkLasna: bigint;

  constructor(m: Manifest) {
    this.m = m;
    this.base = createPublicClient({ chain: chainOf(m.base, "ETH"), transport: http(m.base.rpc), batch: { multicall: false } }) as PublicClient;
    this.lasna = createPublicClient({ chain: chainOf(m.lasna, m.network === "local" ? "ETH" : "lREACT"), transport: http(m.lasna.rpc) }) as PublicClient;
    this.chunkBase = m.network === "local" ? 10_000n : /\/\/sepolia\.base\.org/.test(m.base.rpc) ? 200n : 50_000n;
    this.chunkLasna = 20_000n;
    this.nextBase = BigInt(m.base.deployBlock);
    this.nextLasna = BigInt(m.lasna.deployBlock);
    this.focus = m.borrower;
    this.state = {
      schema: 2,
      anchor: { ts: 0, base: 0, lasna: 0 },
      oracle: { priceE6: 0n, version: 0, updatedAt: 0 },
      routeTriggerE6: BigInt(m.triggerPriceE6 || DEMO_TRIGGER_E6),
      position: { open: false, collateralE18: 0n, debtE6: 0n, reserveE6: 0n, triggerE6: DEMO_TRIGGER_E6, maxRepayE6: 0n, enabled: false, configVersion: 0 },
      liquidityE6: 0n,
      wallet: { colE18: 0n, musdE6: 0n, colApproved: false, musdApproved: false },
      runs: [],
      events: [],
      paid: [],
      requested: [],
      replaying: false,
      nextId: 0,
      source: { kind: m.network, syncing: true },
      focus: m.borrower,
      accounts: [],
      liquidations: [],
      loops: [],
      feed: null,
      routeActive: false,
      routes: 0,
    };
  }

  subscribe = (l: () => void) => {
    this.listeners.add(l);
    return () => void this.listeners.delete(l);
  };
  get = () => this.state;
  private emit() {
    this.listeners.forEach((l) => l());
  }

  start() {
    void this.tick();
    window.setInterval(() => void this.tick(), this.m.network === "local" ? 1500 : 4000);
  }
  refreshSoon() {
    window.setTimeout(() => void this.tick(), 400);
  }

  /** Shows another borrower's loan: the connected wallet or one of the demo loans. */
  setFocus(address: Address) {
    if (lc(address) === lc(this.focus)) return;
    this.focus = address;
    this.state = { ...this.state, focus: address, source: { ...this.state.source!, syncing: true } };
    this.emit();
    void this.tick();
  }

  /** getLogs in chunks from `from` to `to`; halves the chunk when an RPC refuses the range. */
  private async scan(client: PublicClient, which: "base" | "lasna", address: Address[], events: readonly unknown[], from: bigint, to: bigint) {
    const out: DecodedLog[] = [];
    let start = from;
    while (start <= to) {
      const size = which === "base" ? this.chunkBase : this.chunkLasna;
      const end = start + size - 1n > to ? to : start + size - 1n;
      try {
        const logs = await client.getLogs({ address, events: events as never, fromBlock: start, toBlock: end, strict: false });
        out.push(...(logs as unknown as DecodedLog[]));
        start = end + 1n;
      } catch (e) {
        if (size <= 50n) throw e;
        if (which === "base") this.chunkBase = size / 2n;
        else this.chunkLasna = size / 2n;
      }
    }
    return out;
  }

  private async timestamps(chain: ChainKey, client: PublicClient, blocks: bigint[]) {
    const missing = [...new Set(blocks.map(String))].filter((b) => !this.times.has(`${chain}:${b}`));
    for (let i = 0; i < missing.length; i += 8) {
      await Promise.all(
        missing.slice(i, i + 8).map(async (b) => {
          const blk = await client.getBlock({ blockNumber: BigInt(b) });
          this.times.set(`${chain}:${b}`, Number(blk.timestamp));
        }),
      );
    }
  }
  private ts(chain: ChainKey, block: bigint) {
    return this.times.get(`${chain}:${block}`) ?? 0;
  }

  /** Borrowers with an open loan, from the vault's own events, plus the demo loans. */
  private openBorrowers(): Address[] {
    const open = new Map<string, Address>();
    for (const l of this.baseLogs) {
      const b = l.args.borrower as Address | undefined;
      if (!b) continue;
      if (l.eventName === "PositionOpened") open.set(lc(b), b);
      if (l.eventName === "PositionClosed" || l.eventName === "Liquidated") open.delete(lc(b));
    }
    for (const d of [this.m.demo?.protected, this.m.demo?.unprotected, this.m.borrower, this.focus]) if (d) open.set(lc(d), d);
    return [...open.values()];
  }

  private async positions(addrs: Address[]): Promise<RawPosition[]> {
    const m = this.m;
    const call = (a: Address) => ({ address: m.base.vault, abi: vaultAbi, functionName: "positionOf" as const, args: [a] as const });
    if (this.base.chain?.contracts?.multicall3) {
      const out = await this.base.multicall({ contracts: addrs.map(call), allowFailure: false });
      return out as unknown as RawPosition[];
    }
    return Promise.all(addrs.map((a) => this.base.readContract(call(a)) as Promise<RawPosition>));
  }

  private async tick() {
    if (this.busy) {
      this.again = true;
      return;
    }
    this.busy = true;
    const m = this.m;
    const focus = this.focus;
    try {
      const [headB, headL] = await Promise.all([this.base.getBlockNumber(), this.lasna.getBlockNumber()]);
      if (headB >= this.nextBase) {
        const logs = await this.scan(this.base, "base", [m.base.oracle, m.base.vault], [...eventsOf(oracleAbi), ...eventsOf(vaultAbi)], this.nextBase, headB);
        this.baseLogs.push(...logs);
        this.nextBase = headB + 1n;
      }
      if (headL >= this.nextLasna) {
        const logs = await this.scan(this.lasna, "lasna", [m.lasna.reactiveRepay], eventsOf(reactiveAbi), this.nextLasna, headL);
        this.lasnaLogs.push(...logs);
        this.nextLasna = headL + 1n;
      }
      if (this.oracleOwner === null)
        this.oracleOwner = await this.base.readContract({ address: m.base.oracle, abi: oracleAbi, functionName: "owner" }).catch(() => "");
      const borrowers = this.openBorrowers();
      const [latest, liquidity, colBal, musdBal, colAllow, musdAllow, routeTrigger, routes, feed, rows] = await Promise.all([
        this.base.readContract({ address: m.base.oracle, abi: oracleAbi, functionName: "latest" }),
        this.base.readContract({ address: m.base.vault, abi: vaultAbi, functionName: "liquidity" }),
        this.base.readContract({ address: m.base.collateral, abi: erc20Abi, functionName: "balanceOf", args: [focus] }),
        this.base.readContract({ address: m.base.musd, abi: erc20Abi, functionName: "balanceOf", args: [focus] }),
        this.base.readContract({ address: m.base.collateral, abi: erc20Abi, functionName: "allowance", args: [focus, m.base.vault] }),
        this.base.readContract({ address: m.base.musd, abi: erc20Abi, functionName: "allowance", args: [focus, m.base.vault] }),
        this.lasna.readContract({ address: m.lasna.reactiveRepay, abi: reactiveAbi, functionName: "triggerOf", args: [focus] }).catch(() => 0n),
        this.lasna.readContract({ address: m.lasna.reactiveRepay, abi: reactiveAbi, functionName: "routeCount" }).catch(() => 0n),
        m.base.priceFeed
          ? this.base.readContract({ address: m.base.priceFeed, abi: feedAbi, functionName: "latestRoundData" }).catch(() => null)
          : Promise.resolve(null),
        this.positions(borrowers),
      ]);
      await this.timestamps("base", this.base, this.baseLogs.filter((l) => l.eventName !== "PriceUpdated").map((l) => l.blockNumber));
      await this.timestamps("lasna", this.lasna, this.lasnaLogs.map((l) => l.blockNumber));
      if (lc(focus) !== lc(this.focus)) return; // the view changed mid-read; the next tick reads the new borrower

      const positions = new Map(borrowers.map((b, i) => [lc(b), rows[i]]));
      this.state = this.build({
        latest,
        positions,
        borrowers,
        liquidity,
        wallet: { colBal, musdBal, colAllow, musdAllow },
        routeTrigger: routeTrigger as bigint,
        routes: Number(routes),
        feed: feed ? { priceE6: ((feed[1] as bigint) * 1_000_000n) / 100_000_000n, updatedAt: Number(feed[3]) } : null,
        headB: Number(headB),
        headL: Number(headL),
      });
    } catch (e) {
      const msg = (e as { shortMessage?: string; message?: string }).shortMessage ?? (e as Error).message ?? "RPC error";
      this.state = { ...this.state, source: { ...this.state.source!, syncing: false, error: msg.split("\n")[0] } };
    } finally {
      this.busy = false;
      this.emit();
      if (this.again) {
        this.again = false;
        void this.tick();
      }
    }
  }

  private build(x: {
    latest: readonly [bigint, bigint, bigint];
    positions: Map<string, RawPosition>;
    borrowers: Address[];
    liquidity: bigint;
    wallet: { colBal: bigint; musdBal: bigint; colAllow: bigint; musdAllow: bigint };
    routeTrigger: bigint;
    routes: number;
    feed: { priceE6: bigint; updatedAt: number } | null;
    headB: number;
    headL: number;
  }): SimState {
    const m = this.m;
    const focus = lc(this.focus);
    const [priceNow, versionNow, updatedAtNow] = x.latest;
    const fresh = Date.now() / 1000 <= Number(updatedAtNow) + 15 * 60;
    const key = (version: unknown, origin: unknown) => `${String(version)}:${lc(String(origin))}`;
    const pos = x.positions.get(focus)!;

    const priceLogs = this.baseLogs.filter((l) => l.eventName === "PriceUpdated");
    const requests = new Map<string, DecodedLog>();
    for (const l of this.lasnaLogs) if (l.eventName === "RepayRequested" && lc(String(l.args.borrower)) === focus) requests.set(key(l.args.oracleVersion, l.args.originTxHash), l);
    const callbacks = new Map<string, DecodedLog>();
    for (const l of this.baseLogs)
      if ((l.eventName === "AutoRepaid" || l.eventName === "CallbackSkipped") && lc(String(l.args.borrower)) === focus)
        callbacks.set(key(l.args.oracleVersion, l.args.originTxHash), l);
    const routeLogs = this.baseLogs.filter((l) => l.eventName === "RouteUpdated" && lc(String(l.args.borrower)) === focus);
    // ReactiveRepay emits RepayRequested per borrower in batch order and cuts a callback every 8 borrowers.
    const requestedBy = new Map<string, string[]>();
    for (const l of this.lasnaLogs) {
      if (l.eventName !== "RepayRequested") continue;
      const k = key(l.args.oracleVersion, l.args.originTxHash);
      requestedBy.set(k, [...(requestedBy.get(k) ?? []), String(l.args.borrower)]);
    }
    const batchOf = (k: string) => {
      const all = requestedBy.get(k) ?? [];
      const i = all.findIndex((b) => lc(b) === focus);
      return i < 0 ? undefined : all.slice(Math.floor(i / 8) * 8, Math.floor(i / 8) * 8 + 8);
    };

    const position: Position = {
      open: pos.open,
      collateralE18: pos.collateral,
      debtE6: pos.debt,
      reserveE6: pos.reserve,
      triggerE6: pos.triggerPriceE6 > 0n ? pos.triggerPriceE6 : DEMO_TRIGGER_E6,
      maxRepayE6: pos.maxRepayAmount,
      enabled: pos.enabled,
      configVersion: Number(pos.configVersion),
    };

    const runs: Run[] = priceLogs.map((l) => {
      const version = Number(l.args.version);
      const priceE6 = l.args.priceE6 as bigint;
      const origin: TxRef = { tx: l.transactionHash, block: Number(l.blockNumber), ts: Number(l.args.updatedAt) };
      const k = key(l.args.version, l.transactionHash);
      const req = requests.get(k);
      const cb = callbacks.get(k);
      // The rule the vault had published for this borrower when the price landed (ReactiveRepay mirrors it).
      const rule = [...routeLogs].reverse().find((r) => before(r, l));
      const ruleOn = !!rule && (rule.args.active as boolean);
      const trigger = ruleOn ? (rule!.args.triggerPriceE6 as bigint) : 0n;
      const routeTriggered = !!req || (ruleOn && priceE6 <= trigger);
      const status: RunStatus = cb ? (cb.eventName === "AutoRepaid" ? "repaid" : "skipped") : req ? "requested" : !ruleOn ? "off" : routeTriggered ? "waiting" : "above";
      const run: Run = {
        version,
        priceE6,
        routeTriggered,
        origin,
        request: req ? ref(req, this.ts("lasna", req.blockNumber)) : undefined,
        callback: cb ? ref(cb, this.ts("base", cb.blockNumber)) : undefined,
        status,
        before: { open: pos.open, collateralE18: pos.collateral, debtE6: pos.debt, reserveE6: pos.reserve, maxRepayE6: pos.maxRepayAmount, enabled: pos.enabled, triggerE6: trigger || position.triggerE6 },
        pushedAtMs: origin.ts * 1000,
        batch: req ? batchOf(k) : undefined,
      };
      if (cb?.eventName === "AutoRepaid") {
        const a = cb.args as Record<string, bigint>;
        const target = targetDebtE6(collateralValueE6(pos.collateral, priceE6));
        const gap = a.debtBefore > target ? a.debtBefore - target : 0n;
        run.repay = {
          amountE6: a.amount,
          cap: a.amount === gap ? "gap" : a.amount === a.reserveBefore ? "reserve" : "limit",
          debtBeforeE6: a.debtBefore,
          debtAfterE6: a.debtAfter,
          reserveBeforeE6: a.reserveBefore,
          reserveAfterE6: a.reserveAfter,
        };
        run.before = { ...run.before, debtE6: a.debtBefore, reserveE6: a.reserveBefore };
        run.checks = CHECKS.map(([label, detail]) => ({ label, detail, state: "ok" }) as Check);
      } else if (cb) {
        const reason = Number(cb.args.reason);
        const at = SKIP_CHECK_INDEX[reason] ?? 9;
        run.skipReason = SKIP_REASONS[reason] ?? `reason ${reason}`;
        run.checks = CHECKS.map(([label, detail], i) => ({
          label,
          detail: i === at ? run.skipReason! : detail,
          state: i < at ? "ok" : i === at ? "fail" : "unreached",
        }));
      }
      return run;
    });

    // One latency sample per callback transaction: it may serve up to eight borrowers at once.
    const originByKey = new Map(priceLogs.map((l) => [key(l.args.version, l.transactionHash), l]));
    const firstRequest = new Map<string, DecodedLog>();
    for (const l of this.lasnaLogs) if (l.eventName === "RepayRequested") firstRequest.set(key(l.args.oracleVersion, l.args.originTxHash), firstRequest.get(key(l.args.oracleVersion, l.args.originTxHash)) ?? l);
    const byTx = new Map<string, { origin: DecodedLog; cb: DecodedLog; borrowers: number; repaid: number }>();
    for (const l of this.baseLogs) {
      if (l.eventName !== "AutoRepaid" && l.eventName !== "CallbackSkipped") continue;
      const origin = originByKey.get(key(l.args.oracleVersion, l.args.originTxHash));
      if (!origin) continue;
      const e = byTx.get(l.transactionHash) ?? { origin, cb: l, borrowers: 0, repaid: 0 };
      e.borrowers++;
      if (l.eventName === "AutoRepaid") e.repaid++;
      byTx.set(l.transactionHash, e);
    }
    const loops: LoopSample[] = [...byTx.values()].map(({ origin, cb, borrowers, repaid }) => {
      const o: TxRef = { tx: origin.transactionHash, block: Number(origin.blockNumber), ts: Number(origin.args.updatedAt) };
      const c = ref(cb, this.ts("base", cb.blockNumber));
      const req = firstRequest.get(key(origin.args.version, origin.transactionHash));
      return {
        version: Number(origin.args.version),
        priceE6: origin.args.priceE6 as bigint,
        origin: o,
        request: req ? ref(req, this.ts("lasna", req.blockNumber)) : undefined,
        callback: c,
        borrowers,
        repaid,
        seconds: c.ts - o.ts,
        blocks: c.block - o.block,
      };
    });

    const accounts: AccountRow[] = x.borrowers.map((b) => {
      const p = x.positions.get(lc(b))!;
      const r = ratioBps(collateralValueE6(p.collateral, priceNow), p.debt);
      return {
        address: b,
        open: p.open,
        collateralE18: p.collateral,
        debtE6: p.debt,
        reserveE6: p.reserve,
        triggerE6: p.triggerPriceE6,
        maxRepayE6: p.maxRepayAmount,
        enabled: p.enabled,
        ratioBps: r,
        liquidatable: p.open && p.debt > 0n && fresh && r !== null && r < LIQ_BPS,
      };
    });

    const liquidations: Liquidation[] = this.baseLogs
      .filter((l) => l.eventName === "Liquidated")
      .map((l) => {
        const a = l.args as Record<string, bigint | string>;
        return {
          borrower: a.borrower as string,
          liquidator: a.liquidator as string,
          priceE6: a.priceE6 as bigint,
          debtE6: a.debtRepaid as bigint,
          seizedE18: a.collateralSeized as bigint,
          returnedE18: a.collateralReturned as bigint,
          reserveE6: a.reserveReturned as bigint,
          tx: l.transactionHash,
          block: Number(l.blockNumber),
          ts: this.ts("base", l.blockNumber),
        };
      });

    const events: LogEvent[] = [
      ...this.baseLogs.map((l) => ({ l, chain: "base" as ChainKey })),
      ...this.lasnaLogs.map((l) => ({ l, chain: "lasna" as ChainKey })),
    ]
      .map(({ l, chain }, i) => ({
        id: i,
        chain,
        name: l.eventName,
        tx: l.transactionHash,
        block: Number(l.blockNumber),
        ts: l.eventName === "PriceUpdated" ? Number(l.args.updatedAt) : this.ts(chain, l.blockNumber),
        // Chainlink round ids (>= 2^64) have no oracle-version page; they show in `fields` as "Chainlink round N".
        version: l.args.oracleVersion !== undefined ? (BigInt(l.args.oracleVersion as bigint) >= FEED_ROUND_BASE ? undefined : Number(l.args.oracleVersion)) : l.args.version !== undefined ? Number(l.args.version) : undefined,
        fields: Object.entries(l.args).map(([k, v]) => [k, formatField(k, v)] as [string, string]),
      }))
      .sort((a, b) => a.ts - b.ts || a.id - b.id);

    const approved = (v: bigint) => v >= 10n ** 36n;
    return {
      ...this.state,
      oracle: { priceE6: priceNow, version: Number(versionNow), updatedAt: Number(updatedAtNow) },
      routeTriggerE6: x.routeTrigger > 0n ? x.routeTrigger : position.triggerE6,
      routeActive: x.routeTrigger > 0n,
      routes: x.routes,
      position,
      liquidityE6: x.liquidity,
      wallet: { colE18: x.wallet.colBal, musdE6: x.wallet.musdBal, colApproved: approved(x.wallet.colAllow), musdApproved: approved(x.wallet.musdAllow) },
      runs,
      events,
      paid: runs.filter((r) => r.status === "repaid").map((r) => r.version),
      requested: runs.filter((r) => r.request).map((r) => r.version),
      focus: this.focus,
      accounts,
      liquidations,
      loops,
      feed: x.feed,
      oracleOwner: this.oracleOwner ?? undefined,
      source: { kind: m.network, syncing: false, syncedAt: Date.now(), baseHead: x.headB, lasnaHead: x.headL },
    };
  }
}
