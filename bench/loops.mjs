#!/usr/bin/env node
/**
 * Full-loop benchmark on the live testnet deployment.
 *
 * For each planned price update: push the price with the oracle owner (PriceOracle.setPrice), then follow the loop
 * by event data only: PriceUpdated (Base Sepolia) → RepayRequested for (origin tx, version, borrower) on Lasna →
 * AutoRepaid or CallbackSkipped for the same triple on Base Sepolia. Every attempt is kept in the raw data.
 *
 *   node bench/loops.mjs                      # default plan, the protected demo loan
 *   LOOP_BORROWER=0x… LOOP_TIMEOUT_S=120 node bench/loops.mjs
 *
 * Output: bench/results/<date>-loops/{runs.json, runs.csv, summary.md}
 */
import fs from "node:fs";
import path from "node:path";
import {
  M,
  basePub,
  blockTime,
  findOutcome,
  findRequest,
  json,
  lasnaPub,
  now,
  oracleAbi,
  outDir,
  pct,
  plannedRepay,
  positionOf,
  priceLogOf,
  quantile,
  ratioBps,
  receipt,
  signer,
  sleep,
  toCsv,
  txLink,
  usd,
  write,
} from "./lib.mjs";

/** [scenario, price in USD] or ["back-to-back", [first, second]]. Prices are chosen for the demo loan's state. */
const PLAN = JSON.parse(process.env.LOOP_PLAN ?? "null") ?? [
  ["repay", 990],
  ["repay", 980],
  ["safe-skip", 980],
  ["repay", 970],
  ["repay", 960],
  ["above-trigger", 1400],
  ["repay", 950],
  ["repay", 940],
  ["safe-skip", 940],
  ["back-to-back", [930, 920]],
  ["repay", 910],
  ["repay", 900],
  ["safe-skip", 900],
  ["back-to-back", [890, 880]],
  ["repay", 870],
  ["repay", 860],
  ["repay", 850],
  ["repay", 840],
];
const BORROWER = process.env.LOOP_BORROWER ?? M.borrower;
const VAULT = M.base.vault;
const TIMEOUT_S = Number(process.env.LOOP_TIMEOUT_S ?? 120);
const NO_REQUEST_WAIT_S = 20;
const NETWORK = `${M.base.name} (${M.base.chainId}) → ${M.lasna.name} (${M.lasna.chainId}) → ${M.base.name}`;

const op = signer("OPERATOR");
const runs = [];
let seq = 0;

async function startRun(scenario, price) {
  const priceE6 = BigInt(Math.round(price * 1e6));
  const [before, lasnaFrom] = await Promise.all([positionOf(VAULT, BORROWER), lasnaPub.getBlockNumber()]);
  const hash = await write(op, M.base.oracle, oracleAbi, "setPrice", [priceE6]);
  return { id: ++seq, scenario, priceE6, before, lasnaFrom: Number(lasnaFrom) - 5, hash, sentAt: Date.now() };
}

async function finishRun(r) {
  const rc = await receipt(r.hash);
  const origin = priceLogOf(rc);
  origin.ts = await blockTime(basePub, origin.block);
  const planned = plannedRepay(r.before, r.priceE6);
  const expectRequest = r.before.open && r.before.enabled && r.priceE6 <= r.before.triggerPriceE6;
  const deadline = Date.now() + TIMEOUT_S * 1000;
  let request = null;
  let outcome = null;
  while (Date.now() < deadline) {
    request ??= await findRequest({ fromBlock: r.lasnaFrom, originTx: origin.tx, version: origin.version, borrower: BORROWER });
    outcome = await findOutcome({ vault: VAULT, fromBlock: origin.block, originTx: origin.tx, version: origin.version, borrower: BORROWER });
    if (outcome) break;
    if (!expectRequest && !request && Date.now() - r.sentAt > NO_REQUEST_WAIT_S * 1000) break;
    await sleep(1000);
  }
  const after = await positionOf(VAULT, BORROWER);

  let result;
  let reason = "";
  const missing = [];
  if (outcome?.event === "AutoRepaid") result = "repaid";
  else if (outcome) {
    result = "skipped";
    reason = outcome.reason;
  } else if (!expectRequest && !request) {
    result = "skipped";
    reason = "price above the borrower's trigger: no request on Lasna, by design";
    missing.push("request (by design)", "callback (by design)");
  } else {
    result = "timed_out";
    reason = `no callback within ${TIMEOUT_S} s`;
    if (!request) missing.push("request");
    missing.push("callback");
  }
  if (outcome && !request) missing.push("request (not found on Lasna)");

  // Callback-time balances come from the AutoRepaid event; otherwise from the position read after the run.
  const debtBefore = outcome?.debtBefore ?? r.before.debt;
  const reserveBefore = outcome?.reserveBefore ?? r.before.reserve;
  const debtAfter = outcome?.debtAfter ?? after.debt;
  const reserveAfter = outcome?.reserveAfter ?? after.reserve;
  const full = !!(request && outcome);
  const row = {
    run_id: r.id,
    scenario: r.scenario,
    network: NETWORK,
    vault: VAULT,
    oracle: M.base.oracle,
    reactive_repay: M.lasna.reactiveRepay,
    receiver: M.base.receiver,
    borrower: BORROWER,
    oracle_version: origin.version,
    price_usd: usd(r.priceE6),
    origin_tx: origin.tx,
    origin_link: txLink("base", origin.tx),
    origin_block: origin.block,
    origin_ts: origin.ts,
    request_tx: request?.tx ?? "",
    request_link: txLink("lasna", request?.tx),
    request_block: request?.block ?? "",
    request_ts: request?.ts ?? "",
    callback_tx: outcome?.tx ?? "",
    callback_link: txLink("base", outcome?.tx),
    callback_block: outcome?.block ?? "",
    callback_ts: outcome?.ts ?? "",
    latency_s: outcome ? outcome.ts - origin.ts : "",
    latency_blocks: outcome ? outcome.block - origin.block : "",
    debt_before: usd(debtBefore),
    ratio_before_pct: pct(ratioBps(r.before.collateral, r.priceE6, debtBefore)),
    reserve_before: usd(reserveBefore),
    repay_requested: usd(planned),
    repay_actual: usd(outcome?.amount ?? 0n),
    debt_after: usd(debtAfter),
    ratio_after_pct: pct(ratioBps(after.collateral, r.priceE6, debtAfter)),
    reserve_after: usd(reserveAfter),
    outcome: result,
    reason,
    missing: missing.join("; "),
    in_latency_stats: full,
  };
  runs.push(row);
  console.log(
    `#${row.run_id} ${row.scenario} v${row.oracle_version} $${row.price_usd} → ${row.outcome}${reason ? ` (${reason})` : ""}` +
      (full ? ` ${row.latency_blocks} blocks / ${row.latency_s} s, repaid ${row.repay_actual} (planned ${row.repay_requested})` : ""),
  );
}

const started = now();
console.log(`benchmark: ${PLAN.length} steps on ${NETWORK}, borrower ${BORROWER}`);
for (const [scenario, price] of PLAN) {
  try {
    if (scenario === "back-to-back") {
      // Two updates sent without waiting: consecutive nonces, one right after the other.
      const a = await startRun("back-to-back (1st)", price[0]);
      const b = await startRun("back-to-back (2nd)", price[1]);
      await Promise.all([finishRun(a), finishRun(b)]);
    } else {
      await finishRun(await startRun(scenario, price));
    }
  } catch (e) {
    runs.push({ run_id: ++seq, scenario, price_usd: String(price), outcome: "failed", reason: (e.shortMessage ?? e.message ?? String(e)).split("\n")[0], in_latency_stats: false });
    console.log(`#${seq} ${scenario} failed: ${runs.at(-1).reason}`);
  }
  await sleep(3000);
}
runs.sort((a, b) => a.run_id - b.run_id);

/* ───────── summary ───────── */

const full = runs.filter((r) => r.in_latency_stats);
const secs = full.map((r) => r.latency_s);
const blocks = full.map((r) => r.latency_blocks);
const first = full[0];
const last = full.at(-1);
const blockTimeS = first && last && last.callback_block > first.origin_block ? (last.callback_ts - first.origin_ts) / (last.callback_block - first.origin_block) : null;
const count = (k, v) => runs.filter((r) => r[k] === v).length;
const scenarios = [...new Set(runs.map((r) => r.scenario))];
const outcomes = ["repaid", "skipped", "failed", "timed_out"];
const fmt = (x, d = 1) => (x === null || x === undefined ? "—" : Number(x).toFixed(d));

const name = `${started.slice(0, 10)}-loops${process.env.RUN_SUFFIX ?? ""}`;
const dir = outDir(name);
fs.writeFileSync(path.join(dir, "runs.json"), json({ started, finished: now(), network: NETWORK, deployment: { vault: VAULT, oracle: M.base.oracle, reactiveRepay: M.lasna.reactiveRepay, receiver: M.base.receiver }, borrower: BORROWER, plan: PLAN, runs }));
fs.writeFileSync(path.join(dir, "runs.csv"), toCsv(runs));

const short = (h) => (h ? `${h.slice(0, 10)}…` : "—");
const link = (chain, h) => (h ? `[${short(h)}](${txLink(chain, h)})` : "—");
const md = `# Full-loop benchmark, ${started.slice(0, 10)}

${NETWORK}. Vault \`${VAULT}\`, PriceOracle \`${M.base.oracle}\`, ReactiveRepay \`${M.lasna.reactiveRepay}\`, RepayReceiver \`${M.base.receiver}\`, borrower \`${BORROWER}\`.

Run with \`node bench/loops.mjs\`. Raw data: [runs.json](runs.json), [runs.csv](runs.csv).

## Method

- Each run pushes one price with \`PriceOracle.setPrice\` and follows the loop by event data only: the price transaction's hash and oracle version are indexed in \`RepayRequested\` on Lasna and in \`AutoRepaid\` / \`CallbackSkipped\` on Base Sepolia, together with the borrower. No transaction is matched by time.
- **Latency** = callback block timestamp − price block timestamp, both Base Sepolia blocks (one clock). Timestamps have **1-second resolution**, so the block distance is reported too. Measured Base Sepolia block time over this benchmark: **${fmt(blockTimeS, 3)} s/block**.
- **Latency statistics include only runs with all three transactions** (price, Lasna request, callback), whatever the vault decided (repaid or a safe skip). Runs above the trigger have no request by design and are kept in the raw data only.
- Balances: *before* and *after* are the vault's own numbers from \`AutoRepaid\` at callback time; for skips they come from the position read before the price and after the run. *Planned* is what the vault math would repay at that price from the state when the price was sent; *actual* is what \`AutoRepaid\` reports. The vault recomputes the gap when the callback lands, so the two differ when the debt moved in between (for example the second update of a back-to-back pair, planned before the first repay landed).
- Back-to-back pairs are two \`setPrice\` transactions sent one after the other without waiting. The blocks they were mined in are in the table; when they land a few blocks apart, the first loop can finish before the second price arrives. Callbacks that arrive after a newer price are covered by the unit tests (\`test_OutOfOrderCallbackSkipped\`, \`test_TwoCloseRequestsDeliveredInReverseDebitOnce\`).

## Results

| | Runs |
|---|---|
| Total attempts | ${runs.length} |
${outcomes.map((o) => `| ${o} | ${count("outcome", o)} |`).join("\n")}
| Full loops (in latency statistics) | ${full.length} |
| Timeouts | ${count("outcome", "timed_out")} |

By scenario: ${scenarios.map((s) => `${s} ${count("scenario", s)}`).join(", ")}.

| Latency over ${full.length} full loops | p50 | p95 | min | max |
|---|---|---|---|---|
| Seconds (timestamps, 1 s resolution) | ${fmt(quantile(secs, 0.5))} | ${fmt(quantile(secs, 0.95))} | ${fmt(Math.min(...secs), 0)} | ${fmt(Math.max(...secs), 0)} |
| Blocks | ${fmt(quantile(blocks, 0.5))} | ${fmt(quantile(blocks, 0.95))} | ${fmt(Math.min(...blocks), 0)} | ${fmt(Math.max(...blocks), 0)} |
| Blocks × measured block time | ${fmt(blockTimeS && quantile(blocks, 0.5) * blockTimeS, 2)} s | ${fmt(blockTimeS && quantile(blocks, 0.95) * blockTimeS, 2)} s | | |

Quantiles use linear interpolation between order statistics; with fewer than 20 samples the nearest-rank p95 is the maximum.

## Every run

| # | Scenario | Version | Price | Outcome | Blocks | s | Planned | Actual | Debt | Ratio | Reserve | Price tx | Lasna tx | Callback tx |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
${runs
  .map(
    (r) =>
      `| ${r.run_id} | ${r.scenario} | ${r.oracle_version ? `v${r.oracle_version}` : "—"} | $${r.price_usd} | ${r.outcome}${r.reason ? `: ${r.reason}` : ""} | ${r.latency_blocks ?? ""} | ${r.latency_s ?? ""} | ${r.repay_requested ?? ""} | ${r.repay_actual ?? ""} | ${r.debt_before ?? ""} → ${r.debt_after ?? ""} | ${r.ratio_before_pct ?? ""}% → ${r.ratio_after_pct ?? ""}% | ${r.reserve_before ?? ""} → ${r.reserve_after ?? ""} | ${link("base", r.origin_tx)} | ${link("lasna", r.request_tx)} | ${link("base", r.callback_tx)} |`,
  )
  .join("\n")}
`;
fs.writeFileSync(path.join(dir, "summary.md"), md);
console.log(`\n${full.length} full loops of ${runs.length} attempts. p50 ${fmt(quantile(blocks, 0.5))} blocks / ${fmt(quantile(secs, 0.5))} s, p95 ${fmt(quantile(blocks, 0.95))} blocks / ${fmt(quantile(secs, 0.95))} s`);
console.log(`results: ${path.relative(process.cwd(), dir)}`);
