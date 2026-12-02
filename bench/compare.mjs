#!/usr/bin/env node
/**
 * Controlled comparison: Reactive Network vs a polling keeper, on two identical testnet loans.
 *
 * Arm R: the borrower's loan in the production LendingVault, protected by ReactiveRepay on Lasna.
 * Arm K: the same borrower's loan in the keeper fixture (contracts/script/DeployKeeperFixture.s.sol): a second
 *        LendingVault with the same code, tokens and PriceOracle, whose receiver is the keeper's wallet. The keeper
 *        applies the same decision as ReactiveRepay (once per oracle version, price at or under the trigger) and calls
 *        the same `autoRepay`, so the on-chain policy is identical; only the trigger path differs.
 *
 * Each repetition: reset both loans to the same state, then two price drops at times fixed in advance:
 *   drop 1 hits the auto-repay trigger, drop 2 is deep enough that a loan not yet repaid falls under 120%.
 * A liquidator tries both loans right after drop 2 lands. "Liquidated" is only reported for a successful
 * liquidation transaction.
 *
 *   node bench/compare.mjs
 *   COMPARE_REPS='[{"period":30,"phase":0.5}]' GAP_S=10 node bench/compare.mjs
 *   COMPARE_REPS='[{"period":2,"phase":0.25,"gap":6}, …]'   # per-repetition gap between the drops
 *
 * The schedule (every repetition's period, phase and gap) is written to schedule.json before the first drop.
 *
 * Output: bench/results/<date>-compare/{reps.json, summary.md}
 */
import fs from "node:fs";
import path from "node:path";
import {
  KEEPER_FIXTURE,
  M,
  basePub,
  blockTime,
  json,
  lasnaPub,
  now,
  oracleAbi,
  outDir,
  pct,
  positionOf,
  priceLogOf,
  ratioBps,
  reactiveAbi,
  receipt,
  signer,
  sleep,
  tokenAbi,
  txLink,
  usd,
  vaultAbi,
  write,
  writeAndWait,
} from "./lib.mjs";
import { parseAbiItem } from "viem";

if (!KEEPER_FIXTURE) {
  console.error("No keeper fixture: run contracts/script/DeployKeeperFixture.s.sol first (writes deployments/testnet/keeper.json).");
  process.exit(1);
}

const E6 = 1_000_000n;
const P = {
  start: BigInt(process.env.START_PRICE ?? 1650) * E6,
  drop1: BigInt(process.env.DROP1 ?? 1350) * E6,
  drop2: BigInt(process.env.DROP2 ?? 1150) * E6,
  gapS: Number(process.env.GAP_S ?? 10),
  leadS: Number(process.env.LEAD_S ?? 15),
  tailS: Number(process.env.TAIL_S ?? 30),
  collateral: 10n ** 18n,
  debt: 1_000n * E6,
  reserve: 300n * E6,
  limit: 300n * E6,
  trigger: BigInt(process.env.TRIGGER ?? 1350) * E6,
};
const REPS = JSON.parse(process.env.COMPARE_REPS ?? "null") ?? [
  { period: 30, phase: 0.5 },
  { period: 12, phase: 0.5 },
  { period: 2, phase: 0.5 },
];
const ARMS = {
  reactive: { label: "Reactive Network", vault: M.base.vault },
  keeper: { label: "Polling keeper", vault: KEEPER_FIXTURE.vault },
};

const op = signer("OPERATOR"); // oracle owner, keeper (receiver of the fixture vault) and liquidator
const bw = signer("BORROWER");
const BORROWER = bw.account.address;
if (op.account.address.toLowerCase() !== KEEPER_FIXTURE.keeper.toLowerCase()) throw new Error("OPERATOR must be the fixture's keeper");

const AUTO = parseAbiItem(
  "event AutoRepaid(address indexed borrower, bytes32 indexed originTxHash, uint256 indexed oracleVersion, uint256 priceE6, uint256 amount, uint256 debtBefore, uint256 debtAfter, uint256 reserveBefore, uint256 reserveAfter)",
);
const LIQ = parseAbiItem(
  "event Liquidated(address indexed borrower, address indexed liquidator, uint256 priceE6, uint256 debtRepaid, uint256 collateralSeized, uint256 collateralReturned, uint256 reserveReturned)",
);
const REQ = parseAbiItem("event RepayRequested(bytes32 indexed originTxHash, uint256 indexed oracleVersion, address indexed borrower, uint256 priceE6, address recipient)");
const PRICE = parseAbiItem("event PriceUpdated(uint256 indexed version, uint256 priceE6, uint256 updatedAt)");
const MAX = 2n ** 256n - 1n;
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);

/* ───────── one-time setup: tokens, gas and approvals ───────── */

async function prepare() {
  const bal = await basePub.getBalance({ address: BORROWER });
  if (bal < 50_000_000_000_000n) {
    const h = await op.sendTransaction({ to: BORROWER, value: 200_000_000_000_000n });
    await receipt(h);
    log(`funded borrower gas: ${h}`);
  }
  const tok = (a, who) => basePub.readContract({ address: a, abi: tokenAbi, functionName: "balanceOf", args: [who] });
  if ((await tok(M.base.collateral, BORROWER)) < 3n * 10n ** 18n) await writeAndWait(op, M.base.collateral, tokenAbi, "mint", [BORROWER, 10n * 10n ** 18n]);
  if ((await tok(M.base.musd, BORROWER)) < 3_000n * E6) await writeAndWait(op, M.base.musd, tokenAbi, "mint", [BORROWER, 10_000n * E6]);
  if ((await tok(M.base.musd, op.account.address)) < 3_000n * E6) await writeAndWait(op, M.base.musd, tokenAbi, "mint", [op.account.address, 10_000n * E6]);
  for (const arm of Object.values(ARMS)) {
    for (const [wallet, token] of [
      [bw, M.base.collateral],
      [bw, M.base.musd],
      [op, M.base.musd],
    ]) {
      const a = await basePub.readContract({ address: token, abi: tokenAbi, functionName: "allowance", args: [wallet.account.address, arm.vault] });
      if (a < 10n ** 30n) await writeAndWait(wallet, token, tokenAbi, "approve", [arm.vault, MAX]);
    }
  }
  log("prepared: tokens, gas and approvals in place");
}

/* ───────── reset both loans to the same state ───────── */

async function reset() {
  for (const arm of Object.values(ARMS)) {
    const p = await positionOf(arm.vault, BORROWER);
    if (p.open) {
      if (p.debt > 0n) await writeAndWait(bw, arm.vault, vaultAbi, "repay", [p.debt]);
      await writeAndWait(bw, arm.vault, vaultAbi, "closePosition");
    }
  }
  await writeAndWait(op, M.base.oracle, oracleAbi, "setPrice", [P.start]);
  for (const arm of Object.values(ARMS)) {
    await writeAndWait(bw, arm.vault, vaultAbi, "openPosition", [P.collateral, P.debt]);
    await writeAndWait(bw, arm.vault, vaultAbi, "fundReserve", [P.reserve]);
    await writeAndWait(bw, arm.vault, vaultAbi, "configureProtection", [P.trigger, P.limit, true]);
  }
  // ReactiveRepay must have mirrored the rule before the first drop.
  const until = Date.now() + 90_000;
  for (;;) {
    const t = await lasnaPub.readContract({ address: M.lasna.reactiveRepay, abi: reactiveAbi, functionName: "triggerOf", args: [BORROWER] });
    if (t === P.trigger) break;
    if (Date.now() > until) throw new Error("ReactiveRepay did not mirror the rule within 90 s");
    await sleep(1500);
  }
  const [a, b] = await Promise.all([positionOf(ARMS.reactive.vault, BORROWER), positionOf(ARMS.keeper.vault, BORROWER)]);
  for (const k of ["collateral", "debt", "reserve", "triggerPriceE6", "maxRepayAmount", "enabled"])
    if (a[k] !== b[k]) throw new Error(`loans differ in ${k}`);
  log("reset: two identical loans, rule mirrored on Lasna");
}

/* ───────── the polling keeper ───────── */

function startKeeper({ period, firstTickAt, fromBlock }) {
  const acts = [];
  let handled = 0n;
  let next = fromBlock;
  let stopped = false;
  const tick = async () => {
    const at = Date.now();
    try {
      const head = await basePub.getBlockNumber();
      const logs = next <= head ? await basePub.getLogs({ address: M.base.oracle, event: PRICE, fromBlock: next, toBlock: head }) : [];
      next = head + 1n;
      const newest = logs.at(-1);
      if (newest && newest.args.version > handled && newest.args.priceE6 <= P.trigger) {
        handled = newest.args.version;
        const hash = await op.writeContract({
          address: ARMS.keeper.vault,
          abi: vaultAbi,
          functionName: "autoRepay",
          args: [BORROWER, newest.args.version, newest.transactionHash],
          gas: 300_000n,
        });
        acts.push({ pollAt: at, version: newest.args.version, tx: hash });
        log(`keeper: v${newest.args.version} at $${usd(newest.args.priceE6)} → autoRepay ${hash}`);
      } else acts.push({ pollAt: at, idle: true });
    } catch (e) {
      acts.push({ pollAt: at, error: (e.shortMessage ?? e.message).split("\n")[0] });
    }
  };
  const loop = async () => {
    let k = 0;
    while (firstTickAt + k * period * 1000 < Date.now()) k++;
    while (!stopped) {
      const wait = firstTickAt + k * period * 1000 - Date.now();
      if (wait > 0) await sleep(wait);
      if (stopped) break;
      await tick();
      k++;
    }
  };
  const done = loop();
  return {
    acts,
    stop: async () => {
      stopped = true;
      await done;
    },
  };
}

/* ───────── one repetition ───────── */

async function priceAt(when, priceE6) {
  const wait = when - Date.now();
  if (wait > 0) await sleep(wait);
  const sentAt = Date.now();
  const hash = await op.writeContract({ address: M.base.oracle, abi: oracleAbi, functionName: "setPrice", args: [priceE6], gas: 120_000n });
  const r = await receipt(hash);
  const p = priceLogOf(r);
  p.ts = await blockTime(basePub, p.block);
  p.priceE6 = priceE6;
  p.scheduledAt = when;
  p.sentAt = sentAt;
  return p;
}

async function liquidateIfPossible(arm) {
  const can = await basePub.readContract({ address: arm.vault, abi: vaultAbi, functionName: "isLiquidatable", args: [BORROWER] });
  if (!can) return { attempted: false, liquidated: false, note: "not liquidatable when checked right after drop 2" };
  try {
    const hash = await write(op, arm.vault, vaultAbi, "liquidate", [BORROWER]);
    const r = await receipt(hash);
    return { attempted: true, liquidated: r.status === "success", tx: hash, block: Number(r.blockNumber), note: r.status === "success" ? "liquidation transaction succeeded" : "liquidation transaction reverted" };
  } catch (e) {
    return { attempted: true, liquidated: false, note: `liquidation rejected: ${(e.shortMessage ?? e.message).split("\n")[0]}` };
  }
}

async function armResult(arm, drop1, drop2, lasnaFrom) {
  const repays = await basePub.getLogs({ address: arm.vault, event: AUTO, args: { borrower: BORROWER }, fromBlock: BigInt(drop1.block) });
  const liqs = await basePub.getLogs({ address: arm.vault, event: LIQ, args: { borrower: BORROWER }, fromBlock: BigInt(drop1.block) });
  const rows = [];
  for (const l of repays) {
    const ts = await blockTime(basePub, l.blockNumber);
    const fromDrop = Number(l.args.oracleVersion) === Number(drop1.version) ? drop1 : drop2;
    const row = {
      version: Number(l.args.oracleVersion),
      tx: l.transactionHash,
      block: Number(l.blockNumber),
      ts,
      amount: l.args.amount,
      debtAfter: l.args.debtAfter,
      reserveAfter: l.args.reserveAfter,
      afterDrop: fromDrop === drop1 ? 1 : 2,
      blocksAfterDrop: Number(l.blockNumber) - fromDrop.block,
      secondsAfterDrop: ts - fromDrop.ts,
      beforeDrop2: Number(l.blockNumber) < drop2.block,
    };
    if (arm === ARMS.reactive) {
      const req = await lasnaPub.getLogs({ address: M.lasna.reactiveRepay, event: REQ, args: { originTxHash: l.args.originTxHash, oracleVersion: l.args.oracleVersion, borrower: BORROWER }, fromBlock: BigInt(lasnaFrom) });
      row.lasnaTx = req[0]?.transactionHash ?? null;
    }
    rows.push(row);
  }
  // Debt when drop 2 landed: the starting debt less every repay mined in an earlier block.
  const debtAtDrop2 = rows.filter((r) => r.block < drop2.block).reduce((d, r) => (r.debtAfter < d ? r.debtAfter : d), P.debt);
  const ratioAtDrop2 = ratioBps(P.collateral, drop2.priceE6, debtAtDrop2);
  const final = await positionOf(arm.vault, BORROWER);
  return {
    repays: rows,
    firstRepayAfterDrop1: rows.find((r) => r.afterDrop === 1) ?? null,
    debtAtDrop2,
    ratioAtDrop2,
    reachedLiquidationThreshold: ratioAtDrop2 !== null && ratioAtDrop2 < 12_000n,
    liquidationTx: liqs[0]?.transactionHash ?? null,
    final: { open: final.open, debt: final.debt, reserve: final.reserve, collateral: final.collateral, ratioBps: final.open ? ratioBps(final.collateral, drop2.priceE6, final.debt) : null },
  };
}

async function repetition(i, cfg) {
  log(`── repetition ${i + 1}: keeper period ${cfg.period} s, phase ${cfg.phase}, gap ${cfg.gap ?? P.gapS} s`);
  await reset();
  const lasnaFrom = Number(await lasnaPub.getBlockNumber()) - 5;
  const t1 = Date.now() + P.leadS * 1000;
  const gapS = cfg.gap ?? P.gapS;
  const t2 = t1 + gapS * 1000;
  // The keeper's clock is fixed before the drops: its first poll after drop 1 is (1 − phase) × period after t1.
  const firstTickAt = t1 - cfg.phase * cfg.period * 1000;
  const keeper = startKeeper({ period: cfg.period, firstTickAt, fromBlock: (await basePub.getBlockNumber()) + 1n });
  const drop1 = await priceAt(t1, P.drop1);
  log(`drop 1: $${usd(P.drop1)} v${drop1.version} block ${drop1.block} ${drop1.tx}`);
  const drop2 = await priceAt(t2, P.drop2);
  log(`drop 2: $${usd(P.drop2)} v${drop2.version} block ${drop2.block} ${drop2.tx}`);
  const liq = {};
  [liq.reactive, liq.keeper] = await Promise.all([liquidateIfPossible(ARMS.reactive), liquidateIfPossible(ARMS.keeper)]);
  log(`liquidator: reactive arm → ${liq.reactive.note}; keeper arm → ${liq.keeper.note}`);
  await sleep(P.tailS * 1000);
  await keeper.stop();
  const [r, k] = await Promise.all([armResult(ARMS.reactive, drop1, drop2, lasnaFrom), armResult(ARMS.keeper, drop1, drop2, lasnaFrom)]);
  return {
    repetition: i + 1,
    gapPlannedS: gapS,
    keeper: { period: cfg.period, phase: cfg.phase, firstPollAfterDrop1S: (1 - cfg.phase) * cfg.period, polls: keeper.acts.map((a) => ({ ...a, pollAt: new Date(a.pollAt).toISOString() })) },
    drop1: { ...drop1, scheduledAt: new Date(drop1.scheduledAt).toISOString(), sentAt: new Date(drop1.sentAt).toISOString() },
    drop2: { ...drop2, scheduledAt: new Date(drop2.scheduledAt).toISOString(), sentAt: new Date(drop2.sentAt).toISOString() },
    gapBlocks: drop2.block - drop1.block,
    gapSeconds: drop2.ts - drop1.ts,
    arms: { reactive: { ...r, liquidation: liq.reactive }, keeper: { ...k, liquidation: liq.keeper } },
  };
}

/* ───────── run ───────── */

const started = now();
log(`comparison on ${M.base.name}: borrower ${BORROWER}, reactive vault ${ARMS.reactive.vault}, keeper vault ${ARMS.keeper.vault}`);
const dir = outDir(`${started.slice(0, 10)}-compare${process.env.RUN_SUFFIX ?? ""}`);
// Published before the first drop: what will run, in which order.
fs.writeFileSync(
  path.join(dir, "schedule.json"),
  json({ writtenAt: now(), parameters: P, repetitions: REPS.map((c, i) => ({ repetition: i + 1, period: c.period, phase: c.phase, gap: c.gap ?? P.gapS, firstPollAfterDrop1S: (1 - c.phase) * c.period })) }),
);
await prepare();
const reps = [];
for (const [i, cfg] of REPS.entries()) {
  try {
    reps.push(await repetition(i, cfg));
  } catch (e) {
    reps.push({ repetition: i + 1, keeper: cfg, failed: (e.shortMessage ?? e.message).split("\n")[0] });
    log(`repetition ${i + 1} failed: ${reps.at(-1).failed}`);
  }
}

fs.writeFileSync(path.join(dir, "reps.json"), json({ started, finished: now(), parameters: P, repetitions: REPS, borrower: BORROWER, vaults: { reactive: ARMS.reactive.vault, keeper: ARMS.keeper.vault, keeperWallet: KEEPER_FIXTURE.keeper }, reps }));

const link = (chain, h) => (h ? `[${h.slice(0, 10)}…](${txLink(chain, h)})` : "—");
const first = (a) => (a.firstRepayAfterDrop1 ? `${a.firstRepayAfterDrop1.blocksAfterDrop} blocks / ${a.firstRepayAfterDrop1.secondsAfterDrop} s ${link("base", a.firstRepayAfterDrop1.tx)}` : "none before the end");
const fate = (a) =>
  a.liquidation.liquidated
    ? `**liquidated** ${link("base", a.liquidation.tx)}`
    : a.reachedLiquidationThreshold
      ? "reached the liquidation threshold, not liquidated"
      : `stayed above 120% (${pct(a.ratioAtDrop2)}% at drop 2)`;
const fin = (a) => (a.final.open ? `debt ${usd(a.final.debt)}, reserve ${usd(a.final.reserve)}, ${pct(a.final.ratioBps)}%` : "closed by liquidation");
const ok = reps.filter((r) => !r.failed);
const groups = new Map();
for (const r of ok) {
  const k = `${r.keeper.period} s · phase ${r.keeper.phase} · gap ${r.gapPlannedS ?? P.gapS} s`;
  groups.set(k, [...(groups.get(k) ?? []), r]);
}
const above = (a) => !a.reachedLiquidationThreshold && !a.liquidation.liquidated;
const q = (xs, f) => {
  if (!xs.length) return "—";
  const v = [...xs].sort((a, b) => a - b);
  const i = (v.length - 1) * f;
  const lo = Math.floor(i);
  return (v[lo] + (v[Math.ceil(i)] - v[lo]) * (i - lo)).toFixed(1);
};
const lat = (arm) => {
  const xs = ok.map((r) => r.arms[arm].firstRepayAfterDrop1).filter(Boolean);
  return { n: xs.length, b: xs.map((x) => x.blocksAfterDrop), s: xs.map((x) => x.secondsAfterDrop) };
};
const LR = lat("reactive");
const LK = lat("keeper");
const aggregate = `## By configuration

| Keeper config | Runs | Reactive above 120% at drop 2 | Keeper above 120% at drop 2 | Keeper reached the threshold | Keeper liquidated (receipt confirmed) | Reactive liquidated |
|---|---|---|---|---|---|---|
${[...groups.entries()]
  .map(([k, rs]) => `| ${k} | ${rs.length} | ${rs.filter((r) => above(r.arms.reactive)).length}/${rs.length} | ${rs.filter((r) => above(r.arms.keeper)).length}/${rs.length} | ${rs.filter((r) => r.arms.keeper.reachedLiquidationThreshold).length} | ${rs.filter((r) => r.arms.keeper.liquidation.liquidated).length} | ${rs.filter((r) => r.arms.reactive.liquidation.liquidated).length} |`)
  .join("\n")}
| **All** | ${ok.length} | ${ok.filter((r) => above(r.arms.reactive)).length}/${ok.length} | ${ok.filter((r) => above(r.arms.keeper)).length}/${ok.length} | ${ok.filter((r) => r.arms.keeper.reachedLiquidationThreshold).length} | ${ok.filter((r) => r.arms.keeper.liquidation.liquidated).length} | ${ok.filter((r) => r.arms.reactive.liquidation.liquidated).length} |

Failed repetitions: ${reps.length - ok.length}.

| First repay after drop 1 | Samples | p50 blocks | p95 blocks | p50 s | p95 s |
|---|---|---|---|---|---|
| Reactive | ${LR.n} of ${ok.length} | ${q(LR.b, 0.5)} | ${q(LR.b, 0.95)} | ${q(LR.s, 0.5)} | ${q(LR.s, 0.95)} |
| Keeper | ${LK.n} of ${ok.length} | ${q(LK.b, 0.5)} | ${q(LK.b, 0.95)} | ${q(LK.s, 0.5)} | ${q(LK.s, 0.95)} |

Quantiles by linear interpolation; with these sample sizes p95 is close to the maximum. Samples count only repetitions where that arm repaid after drop 1 before the observation ended (a keeper loan liquidated first has none). Seconds are Base Sepolia block timestamps (1 s resolution), measured the same way for both arms: repay block − drop 1 block.

`;
const md = `# Reactive Network vs polling keeper, ${started.slice(0, 10)}

Two identical loans for borrower \`${BORROWER}\`: 1 mCOL against 1,000 mUSD, reserve 300 mUSD, repay limit 300 mUSD per call, trigger $${usd(P.trigger)}, target 150%.

- **Reactive arm:** production LendingVault \`${ARMS.reactive.vault}\`, repaid by ReactiveRepay on Lasna through the callback proxy.
- **Keeper arm:** fixture LendingVault \`${ARMS.keeper.vault}\` (same contract code, tokens and PriceOracle), repaid by a polling keeper (wallet \`${KEEPER_FIXTURE.keeper}\`, the fixture's receiver). The keeper applies ReactiveRepay's decision (once per oracle version, price at or under the trigger) and calls the same \`autoRepay\`, so the on-chain policy is identical. Differences: the keeper sees only the newest version at each poll, and signs locally with no relay.

Run with \`node bench/compare.mjs\`. Raw data: [reps.json](reps.json).

## Fixed in advance

| Parameter | Value |
|---|---|
| Start price, drop 1, drop 2 | $${usd(P.start)} → $${usd(P.drop1)} (hits the trigger: 135%) → $${usd(P.drop2)} (a loan not yet repaid falls to 115%, under 120%) |
| Drop schedule | drop 1 at arm time + ${P.leadS} s, drop 2 after the repetition's planned gap (default ${P.gapS} s; see [schedule.json](schedule.json)), wall clock; the blocks they were mined in are below |
| Keeper schedule | polls every *period* seconds on a clock fixed before the drops: first poll after drop 1 at (1 − phase) × period |
| Liquidator | right after drop 2 lands, checks \`isLiquidatable\` on both loans and sends \`liquidate\` when true |
| Observation | ${P.tailS} s after drop 2 |

## Results

${groups.size > 1 ? aggregate : ""}## Every repetition

| # | Keeper period / phase / first poll after drop 1 | Planned gap · drops mined (blocks / s apart) | Reactive: first repay after drop 1 | Keeper: first repay after drop 1 | Reactive at drop 2 | Keeper at drop 2 | Reactive final | Keeper final |
|---|---|---|---|---|---|---|---|---|
${reps
  .map((r) =>
    r.failed
      ? `| ${r.repetition} | ${r.keeper.period} s | failed: ${r.failed} | | | | | | |`
      : `| ${r.repetition} | ${r.keeper.period} s / ${r.keeper.phase} / ${r.keeper.firstPollAfterDrop1S} s | ${r.gapPlannedS ?? P.gapS} s · ${r.gapBlocks} / ${r.gapSeconds} | ${first(r.arms.reactive)} | ${first(r.arms.keeper)} | ${fate(r.arms.reactive)} | ${fate(r.arms.keeper)} | ${fin(r.arms.reactive)} | ${fin(r.arms.keeper)} |`,
  )
  .join("\n")}

Drop transactions: ${ok.map((r) => `#${r.repetition} ${link("base", r.drop1.tx)} / ${link("base", r.drop2.tx)}`).join(" · ")}.

Keeper latency has two parts: detection (waiting for the next poll, plus the public RPC catching up with the sequencer) and inclusion of the keeper's own transaction. The keeper reads logs from the manifest RPC and sends to the public Base Sepolia endpoint, the same endpoints the price updates use; a keeper on a private RPC or a websocket subscription would detect sooner, but would still wait for its next poll.

"Liquidated" appears only with a successful \`liquidate\` transaction. "Reached the liquidation threshold" means the ratio at drop 2, from the vault's own repay events, was under 120% without a successful liquidation.
`;
fs.writeFileSync(path.join(dir, "summary.md"), md);
log(`results: ${path.relative(process.cwd(), dir)}`);
