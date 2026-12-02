#!/usr/bin/env node
/**
 * Multi-position benchmark: one price update, nine eligible loans, two callbacks.
 *
 * Fixture: ten throwaway borrower wallets (derived from the BORROWER key, see lib.mjs) with loans in the production
 * LendingVault, so the run goes through the deployed ReactiveRepay and RepayReceiver. Their triggers sit above the
 * public demo loans' $1,350 trigger and the drop stops at $1,500, so the demo loans are never eligible and keep their
 * state. Each run:
 *   1. closes the fixture loans, sets the price to $1,900, reopens all ten (1 mCOL / 1,100 mUSD) with their rules,
 *   2. waits until ReactiveRepay on Lasna has mirrored every rule (triggerOf),
 *   3. pushes one price update to $1,500 and follows it by event data only:
 *      RepayRequested(origin tx, version, borrower) on Lasna → AutoRepaid / CallbackSkipped(borrower, origin tx,
 *      version) on Base Sepolia, grouped by callback transaction,
 *   4. checks every borrower against the vault math, the receipts and the contract state.
 *
 *   node bench/multi.mjs                    # 3 runs
 *   MULTI_RUNS=1 node bench/multi.mjs
 *   node bench/multi.mjs --cleanup          # close the fixture loans
 *
 * Output: bench/results/<date>-multi/{runs.json, borrowers.csv, summary.md}
 */
import fs from "node:fs";
import path from "node:path";
import { parseAbiItem } from "viem";
import {
  M,
  basePub,
  blockTime,
  derivedSigners,
  json,
  lasnaPub,
  now,
  oracleAbi,
  outDir,
  pct,
  plannedRepay,
  positionOf,
  priceLogOf,
  ratioBps,
  reactiveAbi,
  receipt,
  signer,
  sleep,
  toCsv,
  tokenAbi,
  txLink,
  usd,
  vaultAbi,
  writeAndWait,
  SKIP_REASONS,
} from "./lib.mjs";

const E6 = 1_000_000n;
const RUNS = Number(process.env.MULTI_RUNS ?? 3);
const START = 1_900n * E6;
const DROP = 1_500n * E6;
const COLLATERAL = 10n ** 18n;
const DEBT = 1_100n * E6; // 172.73% at $1,900, 136.36% at $1,500 (target debt 1,000 → gap 100)
const LABEL = "xlmflow-multi";
const FIXTURE = [
  ...Array.from({ length: 7 }, () => ({ kind: "full repay", trigger: 1_600n * E6, reserve: 300n * E6, cap: 300n * E6 })),
  { kind: "reserve-limited", trigger: 1_600n * E6, reserve: 40n * E6, cap: 300n * E6 },
  { kind: "cap-limited", trigger: 1_600n * E6, reserve: 300n * E6, cap: 60n * E6 },
  { kind: "out of trigger", trigger: 1_400n * E6, reserve: 300n * E6, cap: 300n * E6 },
];
const VAULT = M.base.vault;
const TIMEOUT_S = Number(process.env.MULTI_TIMEOUT_S ?? 120);

const REQ = parseAbiItem("event RepayRequested(bytes32 indexed originTxHash, uint256 indexed oracleVersion, address indexed borrower, uint256 priceE6, address recipient)");
const AUTO = parseAbiItem(
  "event AutoRepaid(address indexed borrower, bytes32 indexed originTxHash, uint256 indexed oracleVersion, uint256 priceE6, uint256 amount, uint256 debtBefore, uint256 debtAfter, uint256 reserveBefore, uint256 reserveAfter)",
);
const SKIP = parseAbiItem("event CallbackSkipped(address indexed borrower, bytes32 indexed originTxHash, uint256 indexed oracleVersion, uint8 reason)");
const MAX = 2n ** 256n - 1n;
const lc = (a) => a.toLowerCase();
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);

const op = signer("OPERATOR");
const wallets = derivedSigners("BORROWER", FIXTURE.length, LABEL);
const who = wallets.map((w) => w.account.address);

async function prepare() {
  for (const w of wallets) {
    const a = w.account.address;
    if ((await basePub.getBalance({ address: a })) < 20_000_000_000_000n) await receipt(await op.sendTransaction({ to: a, value: 40_000_000_000_000n }));
    const bal = (t) => basePub.readContract({ address: t, abi: tokenAbi, functionName: "balanceOf", args: [a] });
    if ((await bal(M.base.collateral)) < 2n * 10n ** 18n) await writeAndWait(op, M.base.collateral, tokenAbi, "mint", [a, 5n * 10n ** 18n]);
    if ((await bal(M.base.musd)) < 1_500n * E6) await writeAndWait(op, M.base.musd, tokenAbi, "mint", [a, 5_000n * E6]);
  }
  await Promise.all(
    wallets.map(async (w) => {
      for (const t of [M.base.collateral, M.base.musd]) {
        const al = await basePub.readContract({ address: t, abi: tokenAbi, functionName: "allowance", args: [w.account.address, VAULT] });
        if (al < 10n ** 30n) await writeAndWait(w, t, tokenAbi, "approve", [VAULT, MAX]);
      }
    }),
  );
  log(`prepared ${wallets.length} fixture wallets: ${who.join(", ")}`);
}

async function reset() {
  await Promise.all(
    wallets.map(async (w) => {
      const p = await positionOf(VAULT, w.account.address);
      if (!p.open) return;
      if (p.debt > 0n) await writeAndWait(w, VAULT, vaultAbi, "repay", [p.debt]);
      await writeAndWait(w, VAULT, vaultAbi, "closePosition");
    }),
  );
  await writeAndWait(op, M.base.oracle, oracleAbi, "setPrice", [START]);
  await Promise.all(
    wallets.map(async (w, i) => {
      const f = FIXTURE[i];
      await writeAndWait(w, VAULT, vaultAbi, "openPosition", [COLLATERAL, DEBT]);
      await writeAndWait(w, VAULT, vaultAbi, "fundReserve", [f.reserve]);
      await writeAndWait(w, VAULT, vaultAbi, "configureProtection", [f.trigger, f.cap, true]);
    }),
  );
  const until = Date.now() + 180_000;
  for (;;) {
    const t = await Promise.all(who.map((a) => lasnaPub.readContract({ address: M.lasna.reactiveRepay, abi: reactiveAbi, functionName: "triggerOf", args: [a] })));
    const synced = t.filter((x, i) => x === FIXTURE[i].trigger).length;
    if (synced === FIXTURE.length) break;
    if (Date.now() > until) throw new Error(`only ${synced}/${FIXTURE.length} rules mirrored on Lasna after 180 s`);
    await sleep(2000);
  }
  log("reset: ten loans open at $1,900, every rule mirrored on Lasna");
}

async function run(id) {
  await reset();
  const before = await Promise.all(who.map((a) => positionOf(VAULT, a)));
  before.forEach((p, i) => {
    if (p.collateral !== COLLATERAL || p.debt !== DEBT || p.reserve !== FIXTURE[i].reserve || p.maxRepayAmount !== FIXTURE[i].cap || p.triggerPriceE6 !== FIXTURE[i].trigger || !p.enabled)
      throw new Error(`fixture loan ${i} did not start in the planned state`);
  });
  const lasnaFrom = (await lasnaPub.getBlockNumber()) - 5n;
  const rc = await (async () => {
    const h = await op.writeContract({ address: M.base.oracle, abi: oracleAbi, functionName: "setPrice", args: [DROP], gas: 120_000n });
    return receipt(h);
  })();
  const origin = priceLogOf(rc);
  origin.ts = await blockTime(basePub, origin.block);
  log(`run ${id}: price $${usd(DROP)} v${origin.version} block ${origin.block} ${origin.tx}`);

  const eligible = who.filter((_, i) => DROP <= FIXTURE[i].trigger);
  let requests = [];
  let outcomes = [];
  const deadline = Date.now() + TIMEOUT_S * 1000;
  for (;;) {
    requests = await lasnaPub.getLogs({ address: M.lasna.reactiveRepay, event: REQ, args: { originTxHash: origin.tx, oracleVersion: origin.version }, fromBlock: lasnaFrom });
    const q = (event) => basePub.getLogs({ address: VAULT, event, args: { originTxHash: origin.tx, oracleVersion: origin.version }, fromBlock: BigInt(origin.block) });
    outcomes = [...(await q(AUTO)), ...(await q(SKIP))];
    const requested = new Set(requests.map((l) => lc(l.args.borrower)));
    const answered = new Set(outcomes.map((l) => lc(l.args.borrower)));
    if (requested.size >= eligible.length && [...requested].every((b) => answered.has(b))) break;
    if (Date.now() > deadline) break;
    await sleep(1000);
  }
  await sleep(6000); // a late duplicate would show up here
  const q = (event) => basePub.getLogs({ address: VAULT, event, args: { originTxHash: origin.tx, oracleVersion: origin.version }, fromBlock: BigInt(origin.block) });
  outcomes = [...(await q(AUTO)), ...(await q(SKIP))].sort((a, b) => Number(a.blockNumber - b.blockNumber) || a.logIndex - b.logIndex);
  const after = await Promise.all(who.map((a) => positionOf(VAULT, a)));

  // Lasna: the reaction transaction(s) and the batches in request order (ReactiveRepay cuts a batch every 8).
  requests.sort((a, b) => Number(a.blockNumber - b.blockNumber) || a.logIndex - b.logIndex);
  const lasnaTxs = [...new Set(requests.map((l) => l.transactionHash))];
  const requestedOrder = requests.map((l) => l.args.borrower);
  const plannedBatches = [];
  for (let i = 0; i < requestedOrder.length; i += 8) plannedBatches.push(requestedOrder.slice(i, i + 8));

  // Base Sepolia: one entry per callback transaction, with the borrowers it served in log order.
  const cbMap = new Map();
  for (const l of outcomes) {
    const e = cbMap.get(l.transactionHash) ?? { tx: l.transactionHash, block: Number(l.blockNumber), borrowers: [] };
    e.borrowers.push(l.args.borrower);
    cbMap.set(l.transactionHash, e);
  }
  const callbacks = [...cbMap.values()].sort((a, b) => a.block - b.block);
  for (const c of callbacks) {
    c.ts = await blockTime(basePub, c.block);
    c.blocks = c.block - origin.block;
    c.seconds = c.ts - origin.ts;
    c.link = txLink("base", c.tx);
    const r = await basePub.getTransactionReceipt({ hash: c.tx });
    c.status = r.status;
    c.from = r.from;
    c.to = r.to;
    c.matchesPlannedBatch = plannedBatches.some((b) => b.length === c.borrowers.length && b.every((x, i) => lc(x) === lc(c.borrowers[i])));
  }
  const lasna = [];
  for (const h of lasnaTxs) {
    const l = requests.find((x) => x.transactionHash === h);
    lasna.push({ tx: h, block: Number(l.blockNumber), ts: await blockTime(lasnaPub, l.blockNumber), link: txLink("lasna", h) });
  }

  const borrowers = who.map((a, i) => {
    const f = FIXTURE[i];
    const b = before[i];
    const x = after[i];
    const evs = outcomes.filter((l) => lc(l.args.borrower) === lc(a));
    const req = requests.filter((l) => lc(l.args.borrower) === lc(a));
    const ev = evs[0];
    const planned = plannedRepay(b, DROP);
    const actual = ev?.eventName === "AutoRepaid" ? ev.args.amount : 0n;
    const cbIndex = ev ? callbacks.findIndex((c) => c.tx === ev.transactionHash) + 1 : 0;
    const checks = {
      requestedOnce: DROP <= f.trigger ? req.length === 1 : req.length === 0,
      answeredOnce: DROP <= f.trigger ? evs.length === 1 : evs.length === 0,
      repayEqualsPlan: actual === planned,
      withinReserve: actual <= b.reserve,
      withinCap: actual <= b.maxRepayAmount,
      debtMovedByRepay: b.debt - x.debt === actual,
      reserveMovedByRepay: b.reserve - x.reserve === actual,
      eventMatchesState: !ev || ev.eventName !== "AutoRepaid" || (ev.args.debtAfter === x.debt && ev.args.reserveAfter === x.reserve),
    };
    return {
      run_id: id,
      borrower: a,
      role: f.kind,
      trigger_usd: usd(f.trigger),
      reserve_before: usd(b.reserve),
      cap: usd(b.maxRepayAmount),
      debt_before: usd(b.debt),
      ratio_before_pct: pct(ratioBps(b.collateral, DROP, b.debt)),
      planned_repay: usd(planned),
      actual_repay: usd(actual),
      debt_after: usd(x.debt),
      ratio_after_pct: pct(ratioBps(x.collateral, DROP, x.debt)),
      reserve_after: usd(x.reserve),
      outcome: !ev ? (DROP <= f.trigger ? "missing" : "not requested (above trigger)") : ev.eventName === "AutoRepaid" ? "repaid" : `skipped: ${SKIP_REASONS[Number(ev.args.reason)]}`,
      callback: cbIndex ? `#${cbIndex}` : "—",
      callback_tx: ev?.transactionHash ?? "",
      callback_link: txLink("base", ev?.transactionHash),
      all_checks_pass: Object.values(checks).every(Boolean),
      failed_checks: Object.entries(checks)
        .filter(([, v]) => !v)
        .map(([k]) => k)
        .join(" "),
    };
  });

  const others = requestedOrder.filter((b) => !who.some((a) => lc(a) === lc(b)));
  const result = {
    run_id: id,
    oracle_version: origin.version,
    price_usd: usd(DROP),
    origin: { tx: origin.tx, block: origin.block, ts: origin.ts, link: txLink("base", origin.tx) },
    lasna,
    plannedBatches,
    callbacks,
    lastCallback: callbacks.at(-1) ? { blocks: callbacks.at(-1).blocks, seconds: callbacks.at(-1).seconds } : null,
    otherBorrowersRequested: others,
    outcome: callbacks.length === 0 ? "timed_out" : borrowers.every((b) => b.all_checks_pass) && callbacks.every((c) => c.status === "success") ? "ok" : "check_failed",
    borrowers,
  };
  log(
    `run ${id}: ${requests.length} requests in ${lasnaTxs.length} Lasna tx, ${callbacks.length} callbacks (${callbacks.map((c) => `${c.borrowers.length} borrowers, +${c.blocks} blocks/${c.seconds} s`).join("; ")}), ` +
      `${borrowers.filter((b) => b.all_checks_pass).length}/${borrowers.length} borrowers pass every check → ${result.outcome}`,
  );
  return result;
}

if (process.argv.includes("--cleanup")) {
  // Close every fixture loan (removes their routes on Lasna), e.g. before running the keeper comparison.
  await Promise.all(
    wallets.map(async (w) => {
      const p = await positionOf(VAULT, w.account.address);
      if (!p.open) return;
      if (p.debt > 0n) await writeAndWait(w, VAULT, vaultAbi, "repay", [p.debt]);
      await writeAndWait(w, VAULT, vaultAbi, "closePosition");
    }),
  );
  log("fixture loans closed");
  process.exit(0);
}

const started = now();
log(`multi-position benchmark: ${RUNS} runs, vault ${VAULT}, ReactiveRepay ${M.lasna.reactiveRepay}`);
await prepare();
const runs = [];
for (let i = 1; i <= RUNS; i++) {
  try {
    runs.push(await run(i));
  } catch (e) {
    runs.push({ run_id: i, outcome: "failed", error: (e.shortMessage ?? e.message ?? String(e)).split("\n")[0] });
    log(`run ${i} failed: ${runs.at(-1).error}`);
  }
}

/* ───────── output ───────── */

const dir = outDir(`${started.slice(0, 10)}-multi${process.env.RUN_SUFFIX ?? ""}`);
fs.writeFileSync(
  path.join(dir, "runs.json"),
  json({ started, finished: now(), deployment: { vault: VAULT, oracle: M.base.oracle, reactiveRepay: M.lasna.reactiveRepay, receiver: M.base.receiver }, fixture: FIXTURE.map((f, i) => ({ ...f, borrower: who[i] })), startPrice: START, dropPrice: DROP, collateral: COLLATERAL, debt: DEBT, runs }),
);
fs.writeFileSync(path.join(dir, "borrowers.csv"), toCsv(runs.flatMap((r) => r.borrowers ?? [])));

const ok = runs.filter((r) => r.callbacks);
const short = (h) => `${h.slice(0, 10)}…`;
const link = (chain, h) => (h ? `[${short(h)}](${txLink(chain, h)})` : "—");
const md = `# One price update, nine eligible loans, two callbacks: ${started.slice(0, 10)}

Production deployment: LendingVault \`${VAULT}\`, PriceOracle \`${M.base.oracle}\`, ReactiveRepay \`${M.lasna.reactiveRepay}\` (8 borrowers per callback, 32 routes), RepayReceiver \`${M.base.receiver}\`.
Run with \`node bench/multi.mjs\`. Raw data: [runs.json](runs.json), [borrowers.csv](borrowers.csv).

## Fixture (identical at the start of every run)

Ten fixture wallets, each 1 mCOL against 1,100 mUSD, opened at $1,900 (172.73%). Then one price update to **$1,500**: 136.36%, target debt 1,000, gap 100.

| Loans | Trigger | Reserve | Cap per repay | Expected at $1,500 |
|---|---|---|---|---|
| 7 | $1,600 | 300 | 300 | repay 100 → 150% |
| 1 (reserve-limited) | $1,600 | 40 | 300 | repay 40, the whole reserve → 141.50% |
| 1 (cap-limited) | $1,600 | 300 | 60 | repay 60 → 144.23% |
| 1 (out of trigger) | $1,400 | 300 | 300 | no request, nothing moves |

The public demo loans have a $1,350 trigger, so a $1,500 price never makes them eligible. Before each price update the script waits until \`triggerOf\` on Lasna returns every fixture rule. Each borrower is checked against the vault math (planned = min(gap, reserve, cap)), the AutoRepaid event and the position read after the run: requested and answered exactly once, repay = plan, never above reserve or cap, debt and reserve moved by exactly the repay.

## Runs

| Run | Price update | Lasna tx | Callback #1 | Callback #2 | Last callback | Borrowers passing every check | Result |
|---|---|---|---|---|---|---|---|
${runs
  .map((r) =>
    r.callbacks
      ? `| ${r.run_id} | v${r.oracle_version} ${link("base", r.origin.tx)} | ${r.lasna.map((l) => link("lasna", l.tx)).join(" ")} | ${r.callbacks[0] ? `${link("base", r.callbacks[0].tx)} ${r.callbacks[0].borrowers.length} loans, +${r.callbacks[0].blocks} blocks / ${r.callbacks[0].seconds} s` : "—"} | ${r.callbacks[1] ? `${link("base", r.callbacks[1].tx)} ${r.callbacks[1].borrowers.length} loans, +${r.callbacks[1].blocks} blocks / ${r.callbacks[1].seconds} s` : "—"} | +${r.lastCallback?.blocks ?? "—"} blocks / ${r.lastCallback?.seconds ?? "—"} s | ${r.borrowers.filter((b) => b.all_checks_pass).length}/${r.borrowers.length} | ${r.outcome} |`
      : `| ${r.run_id} | — | — | — | — | — | — | ${r.outcome}: ${r.error} |`,
  )
  .join("\n")}

Latency = callback block timestamp − price block timestamp (Base Sepolia, 1 s resolution), with the block distance. Sample size: ${ok.length} run(s).

## Every loan, every run

| Run | Borrower | Role | Trigger | Reserve | Cap | Debt | Ratio | Planned | Actual | Callback | Outcome | Checks |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
${runs
  .flatMap((r) => r.borrowers ?? [])
  .map(
    (b) =>
      `| ${b.run_id} | \`${b.borrower.slice(0, 8)}…\` | ${b.role} | $${b.trigger_usd} | ${b.reserve_before} → ${b.reserve_after} | ${b.cap} | ${b.debt_before} → ${b.debt_after} | ${b.ratio_before_pct}% → ${b.ratio_after_pct}% | ${b.planned_repay} | ${b.actual_repay} | ${b.callback} | ${b.outcome} | ${b.all_checks_pass ? "all pass" : `FAILED: ${b.failed_checks}`} |`,
  )
  .join("\n")}
`;
fs.writeFileSync(path.join(dir, "summary.md"), md);
log(`results: ${path.relative(process.cwd(), dir)}`);
