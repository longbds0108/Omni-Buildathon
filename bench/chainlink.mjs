#!/usr/bin/env node
/**
 * Real Chainlink-triggered loops: no price transaction from xlmflow.
 *
 * Sets up loans whose trigger sits ~10% above the current Chainlink ETH/USD answer, then waits for the next rounds the
 * Chainlink network publishes on Base Sepolia (AnswerUpdated on the aggregator) and follows each one:
 *   AnswerUpdated (Chainlink transmitter's tx) → RepayRequested(origin tx, proxy round id, borrower) on Lasna →
 *   AutoRepaid / CallbackSkipped (LendingVault) or AaveAutoRepaid / CallbackSkipped (AaveProtector) on Base Sepolia.
 *
 *   node bench/chainlink.mjs              # vault loan + Aave loan, 2 rounds
 *   ROUNDS=3 AAVE=0 node bench/chainlink.mjs
 *
 * Opening the vault loan needs a fresh PriceOracle price, so the owner pushes one stress price above the trigger before
 * the wait (no request: it is above the trigger). After the rounds, both rules are switched off (no more callbacks) and
 * the oracle is synced back to Chainlink.
 * Output: bench/results/<date>-chainlink/{rounds.json, summary.md}
 */
import fs from "node:fs";
import path from "node:path";
import { parseAbi, parseAbiItem } from "viem";
import { M, ROOT, basePub, blockTime, derivedSigners, json, lasnaPub, now, oracleAbi, outDir, pct, ratioBps, receipt, signer, sleep, tokenAbi, txLink, usd, vaultAbi, writeAndWait } from "./lib.mjs";

const ROUNDS = Number(process.env.ROUNDS ?? 2);
const WITH_AAVE = process.env.AAVE !== "0";
const DEPLOY = path.join(ROOT, "contracts", "deployments", "testnet");
const A = WITH_AAVE ? JSON.parse(fs.readFileSync(path.join(DEPLOY, "aave.json"), "utf8")) : null;
const OLD_AAVE = path.join(ROOT, "contracts", "deployments", "testnet-2026-11-29", "aave.json");
const E6 = 1_000_000n;
const MAX = 2n ** 256n - 1n;
const AGG = M.base.feedAggregator;
const PHASE = BigInt(M.base.feedPhaseId ?? 1);

const ANSWER = parseAbiItem("event AnswerUpdated(int256 indexed current, uint256 indexed roundId, uint256 updatedAt)");
const REQ = parseAbiItem("event RepayRequested(bytes32 indexed originTxHash, uint256 indexed oracleVersion, address indexed borrower, uint256 priceE6, address recipient)");
const AUTO = parseAbiItem(
  "event AutoRepaid(address indexed borrower, bytes32 indexed originTxHash, uint256 indexed oracleVersion, uint256 priceE6, uint256 amount, uint256 debtBefore, uint256 debtAfter, uint256 reserveBefore, uint256 reserveAfter)",
);
const SKIP = parseAbiItem("event CallbackSkipped(address indexed borrower, bytes32 indexed originTxHash, uint256 indexed oracleVersion, uint8 reason)");
const AAVE_REPAID = parseAbiItem("event AaveAutoRepaid(address indexed borrower, bytes32 indexed originTxHash, uint256 indexed oracleVersion, uint256 amount, uint256 debtBefore, uint256 debtAfter)");
const HF = parseAbiItem("event HealthFactorUpdated(address indexed borrower, uint256 indexed oracleVersion, uint256 healthFactorBefore, uint256 healthFactorAfter, uint256 reserveAfter)");
const feedAbi = parseAbi(["function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)"]);
const poolAbi = parseAbi([
  "function borrow(address asset, uint256 amount, uint256 interestRateMode, uint16 referralCode, address onBehalfOf)",
  "function getUserAccountData(address user) view returns (uint256 totalCollateralBase, uint256 totalDebtBase, uint256 availableBorrowsBase, uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor)",
]);
const protAbi = parseAbi([
  "function configureProtection(uint256 triggerPriceE6, uint256 maxRepayAmount, bool enabled)",
  "function fundReserve(uint256 amount)",
  "function withdrawReserve(uint256 amount)",
  "function ruleOf(address) view returns ((uint256 triggerPriceE6, uint256 maxRepayAmount, uint256 reserve, uint256 configVersion, bool enabled))",
]);
const erc20 = parseAbi(["function approve(address, uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const aaveOracleAbi = parseAbi(["function getAssetPrice(address) view returns (uint256)"]);
const SKIPS = ["NoPosition", "ProtectionDisabled", "StalePrice", "AboveTrigger", "NotLatestVersion", "AlreadyPaid", "ConfiguredAfterVersion", "NothingToRepay", "ReserveEmpty", "NoFeed", "InvalidFeedAnswer", "StaleFeed", "NotLatestRound", "ConfiguredAfterRound"];
const AAVE_SKIPS = ["NoDebt", "ProtectionDisabled", "StalePrice", "AboveTrigger", "NotLatestVersion", "AlreadyPaid", "ConfiguredAfterVersion", "HealthyEnough", "ReserveEmpty", "NoFeed", "InvalidFeedAnswer", "StaleFeed", "NotLatestRound", "ConfiguredAfterRound"];
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
const lc = (a) => a.toLowerCase();

const op = signer("OPERATOR");
const [vw] = derivedSigners("BORROWER", 1, "xlmflow-feed");
const [aw] = derivedSigners("BORROWER", 1, "xlmflow-aave");
const VB = vw.account.address;
const AB = aw.account.address;
const triggerOfAbi = parseAbi(["function triggerOf(address) view returns (uint256)"]);

const started = now();
const [, answer0] = await basePub.readContract({ address: M.base.priceFeed, abi: feedAbi, functionName: "latestRoundData" });
const market = (BigInt(answer0) * E6) / 100_000_000n;
const trigger = (market * 110n) / 100n;
const oraclePrice = (market * 115n) / 100n;
const debt = ((market * 69n) / 100n / E6) * E6; // ~145% at the market price, ~167% at the oracle price used to open
log(`Chainlink ETH/USD $${usd(market)}; trigger $${usd(trigger)}; vault borrower ${VB}${WITH_AAVE ? `, Aave borrower ${AB}` : ""}`);

/* ───────── the vault loan ───────── */

async function prepareVault() {
  if ((await basePub.getBalance({ address: VB })) < 20_000_000_000_000n) await receipt(await op.sendTransaction({ to: VB, value: 60_000_000_000_000n }));
  const bal = (t) => basePub.readContract({ address: t, abi: tokenAbi, functionName: "balanceOf", args: [VB] });
  if ((await bal(M.base.collateral)) < 2n * 10n ** 18n) await writeAndWait(op, M.base.collateral, tokenAbi, "mint", [VB, 5n * 10n ** 18n]);
  if ((await bal(M.base.musd)) < 2_000n * E6) await writeAndWait(op, M.base.musd, tokenAbi, "mint", [VB, 5_000n * E6]);
  for (const t of [M.base.collateral, M.base.musd]) await writeAndWait(vw, t, tokenAbi, "approve", [M.base.vault, MAX]);
  const p = await basePub.readContract({ address: M.base.vault, abi: vaultAbi, functionName: "positionOf", args: [VB] });
  if (p.open) {
    if (p.debt > 0n) await writeAndWait(vw, M.base.vault, vaultAbi, "repay", [p.debt]);
    await writeAndWait(vw, M.base.vault, vaultAbi, "closePosition");
  }
  await writeAndWait(op, M.base.oracle, oracleAbi, "setPrice", [oraclePrice]); // above the trigger: no request
  await writeAndWait(vw, M.base.vault, vaultAbi, "openPosition", [10n ** 18n, debt]);
  await writeAndWait(vw, M.base.vault, vaultAbi, "fundReserve", [300n * E6]);
  await writeAndWait(vw, M.base.vault, vaultAbi, "configureProtection", [trigger, 300n * E6, true]);
  log(`vault loan: 1 mCOL / ${usd(debt)} mUSD (${pct(ratioBps(10n ** 18n, market, debt))}% at the Chainlink price), reserve 300`);
}

/* ───────── the Aave loan ───────── */

async function prepareAave() {
  if ((await basePub.getBalance({ address: AB })) < 20_000_000_000_000n) await receipt(await op.sendTransaction({ to: AB, value: 60_000_000_000_000n }));
  if (fs.existsSync(OLD_AAVE)) {
    const old = JSON.parse(fs.readFileSync(OLD_AAVE, "utf8"));
    const r = await basePub.readContract({ address: old.protector, abi: protAbi, functionName: "ruleOf", args: [AB] });
    if (r.reserve > 0n) await writeAndWait(aw, old.protector, protAbi, "withdrawReserve", [r.reserve]);
    if (r.enabled) await writeAndWait(aw, old.protector, protAbi, "configureProtection", [r.triggerPriceE6, r.maxRepayAmount, false]);
  }
  const acct = await basePub.readContract({ address: A.pool, abi: poolAbi, functionName: "getUserAccountData", args: [AB] });
  if (acct[5] > 1_320_000_000_000_000_000n) {
    const usdcPrice = await basePub.readContract({ address: A.aaveOracle, abi: aaveOracleAbi, functionName: "getAssetPrice", args: [A.usdc] });
    const targetDebtBase = (acct[0] * acct[3] * 100n) / (10_000n * 130n);
    const more = ((targetDebtBase - acct[1]) * E6) / usdcPrice;
    if (more > 0n) await writeAndWait(aw, A.pool, poolAbi, "borrow", [A.usdc, more, 2n, 0, AB]);
  }
  const usdc = await basePub.readContract({ address: A.usdc, abi: erc20, functionName: "balanceOf", args: [AB] });
  await writeAndWait(aw, A.usdc, erc20, "approve", [A.protector, usdc]);
  await writeAndWait(aw, A.protector, protAbi, "fundReserve", [usdc]);
  await writeAndWait(aw, A.protector, protAbi, "configureProtection", [trigger, usdc, true]);
  const a = await basePub.readContract({ address: A.pool, abi: poolAbi, functionName: "getUserAccountData", args: [AB] });
  log(`Aave loan: health factor ${(Number(a[5]) / 1e18).toFixed(4)}, reserve ${(Number(usdc) / 1e6).toFixed(6)} USDC`);
}

await prepareVault();
if (WITH_AAVE) await prepareAave();
for (let i = 0; ; i++) {
  const [t1, t2] = await Promise.all([
    lasnaPub.readContract({ address: M.lasna.reactiveRepay, abi: triggerOfAbi, functionName: "triggerOf", args: [VB] }),
    WITH_AAVE ? lasnaPub.readContract({ address: A.reactiveRepay, abi: triggerOfAbi, functionName: "triggerOf", args: [AB] }) : Promise.resolve(trigger),
  ]);
  if (t1 === trigger && t2 === trigger) break;
  if (i > 90) throw new Error("rules not mirrored on Lasna");
  await sleep(2000);
}
const armedBlock = await basePub.getBlockNumber();
const lasnaFrom = (await lasnaPub.getBlockNumber()) - 5n;
log(`rules mirrored on Lasna; waiting for ${ROUNDS} Chainlink round(s) after block ${armedBlock}`);

/* ───────── wait for real rounds ───────── */

const rounds = [];
let from = armedBlock + 1n;
while (rounds.length < ROUNDS) {
  const head = await basePub.getBlockNumber();
  if (head >= from) {
    const logs = await basePub.getLogs({ address: AGG, event: ANSWER, fromBlock: from, toBlock: head });
    for (const l of logs) if (rounds.length < ROUNDS) rounds.push(l);
    from = head + 1n;
  }
  if (rounds.length < ROUNDS) await sleep(3000);
}

async function follow(l) {
  const tx = l.transactionHash;
  const r = await basePub.getTransactionReceipt({ hash: tx });
  const id = (PHASE << 64n) | l.args.roundId;
  const price = (BigInt(l.args.current) * E6) / 100_000_000n;
  const out = { aggregatorRound: l.args.roundId, proxyRoundId: id, priceE6: price, origin: { tx, block: Number(l.blockNumber), ts: await blockTime(basePub, l.blockNumber), from: r.from, link: txLink("base", tx) } };
  const legs = [{ name: "vault", borrower: VB, reactive: M.lasna.reactiveRepay, emitter: M.base.vault }];
  if (WITH_AAVE) legs.push({ name: "aave", borrower: AB, reactive: A.reactiveRepay, emitter: A.protector });
  for (const leg of legs) {
    let req;
    let res;
    for (let i = 0; i < 90 && !res; i++) {
      req ??= (await lasnaPub.getLogs({ address: leg.reactive, event: REQ, args: { originTxHash: tx, oracleVersion: id, borrower: leg.borrower }, fromBlock: lasnaFrom }))[0];
      const q = async (event) => (await basePub.getLogs({ address: leg.emitter, event, args: { borrower: leg.borrower, originTxHash: tx, oracleVersion: id }, fromBlock: l.blockNumber }))[0];
      res = (await q(leg.name === "vault" ? AUTO : AAVE_REPAID)) ?? (await q(SKIP));
      if (!res && !req && price > trigger && i > 10) break; // above the trigger: no request by design
      if (!res) await sleep(2000);
    }
    const o = { borrower: leg.borrower, request: req ? { tx: req.transactionHash, block: Number(req.blockNumber), link: txLink("lasna", req.transactionHash) } : null };
    if (res) {
      const cr = await basePub.getTransactionReceipt({ hash: res.transactionHash });
      const ts = await blockTime(basePub, res.blockNumber);
      o.callback = { tx: res.transactionHash, block: Number(res.blockNumber), ts, from: cr.from, to: cr.to, link: txLink("base", res.transactionHash), blocks: Number(res.blockNumber) - out.origin.block, seconds: ts - out.origin.ts };
      if (res.eventName === "CallbackSkipped") o.outcome = `skipped: ${(leg.name === "vault" ? SKIPS : AAVE_SKIPS)[Number(res.args.reason)]}`;
      else if (leg.name === "vault") Object.assign(o, { outcome: "repaid", amount: res.args.amount, debt: [res.args.debtBefore, res.args.debtAfter], reserve: [res.args.reserveBefore, res.args.reserveAfter] });
      else {
        const hf = (await basePub.getLogs({ address: A.protector, event: HF, args: { borrower: AB, oracleVersion: id }, fromBlock: res.blockNumber }))[0];
        Object.assign(o, { outcome: "repaid", amount: res.args.amount, debt: [res.args.debtBefore, res.args.debtAfter], healthFactor: hf ? [hf.args.healthFactorBefore, hf.args.healthFactorAfter] : null });
      }
    } else o.outcome = price > trigger ? "no request: above the trigger" : "timed_out";
    out[leg.name] = o;
  }
  return out;
}

const results = [];
for (const l of rounds) {
  results.push(await follow(l));
  const x = results.at(-1);
  log(`round ${x.aggregatorRound} $${usd(x.priceE6)} (tx ${x.origin.tx} from ${x.origin.from}): vault ${x.vault.outcome}${x.vault.callback ? ` +${x.vault.callback.blocks} blocks` : ""}${WITH_AAVE ? `; aave ${x.aave.outcome}${x.aave.callback ? ` +${x.aave.callback.blocks} blocks` : ""}` : ""}`);
}

/* ───────── stop the callbacks and restore the oracle ───────── */

const vp = await basePub.readContract({ address: M.base.vault, abi: vaultAbi, functionName: "positionOf", args: [VB] });
await writeAndWait(vw, M.base.vault, vaultAbi, "configureProtection", [trigger, vp.maxRepayAmount, false]);
if (WITH_AAVE) {
  const r = await basePub.readContract({ address: A.protector, abi: protAbi, functionName: "ruleOf", args: [AB] });
  await writeAndWait(aw, A.protector, protAbi, "configureProtection", [trigger, r.maxRepayAmount, false]);
}
await writeAndWait(op, M.base.oracle, parseAbi(["function syncFromFeed() returns (uint256)"]), "syncFromFeed");
log("both rules switched off, PriceOracle synced back to Chainlink");

const dir = outDir(`${started.slice(0, 10)}-chainlink${process.env.RUN_SUFFIX ?? ""}`);
fs.writeFileSync(path.join(dir, "rounds.json"), json({ started, finished: now(), market, trigger, debt, aggregator: AGG, proxy: M.base.priceFeed, deployment: { vault: M.base.vault, reactiveRepay: M.lasna.reactiveRepay, receiver: M.base.receiver, aave: A }, vaultBorrower: VB, aaveBorrower: WITH_AAVE ? AB : null, rounds: results }));
const link = (c, h) => (h ? `[${h.slice(0, 10)}…](${txLink(c, h)})` : "—");
const line = (x, leg) => {
  const o = x[leg];
  if (!o) return "";
  const what =
    o.outcome === "repaid"
      ? leg === "vault"
        ? `repaid ${usd(o.amount)} mUSD, debt ${usd(o.debt[0])} → ${usd(o.debt[1])}, ratio ${pct(ratioBps(10n ** 18n, x.priceE6, o.debt[0]))}% → ${pct(ratioBps(10n ** 18n, x.priceE6, o.debt[1]))}%`
        : `repaid ${(Number(o.amount) / 1e6).toFixed(6)} USDC on Aave, debt ${(Number(o.debt[0]) / 1e6).toFixed(6)} → ${(Number(o.debt[1]) / 1e6).toFixed(6)}${o.healthFactor ? `, health factor ${(Number(o.healthFactor[0]) / 1e18).toFixed(4)} → ${(Number(o.healthFactor[1]) / 1e18).toFixed(4)}` : ""}`
      : o.outcome;
  return `| ${x.aggregatorRound} | ${leg === "vault" ? "LendingVault" : "Aave V3 (AaveProtector)"} | ${link("base", x.origin.tx)} | ${link("lasna", o.request?.tx)} | ${link("base", o.callback?.tx)} | ${o.callback ? `+${o.callback.blocks} blocks / ${o.callback.seconds} s` : "—"} | ${what} |`;
};
fs.writeFileSync(
  path.join(dir, "summary.md"),
  `# Chainlink-triggered loops, ${started.slice(0, 10)}

No price transaction from xlmflow triggered these loops: each origin is a Chainlink round on Base Sepolia (\`AnswerUpdated\` on aggregator \`${AGG}\`, sent by a Chainlink transmitter), seen by ReactiveRepay through its third subscription. The callbacks carry the proxy round id ((phaseId << 64) | aggregator round) and the vault or AaveProtector re-reads \`latestRoundData()\` from the proxy \`${M.base.priceFeed}\` before moving funds.

Setup (sent before the wait, by us): loans with a trigger of $${usd(trigger)}, 10% above the Chainlink answer of $${usd(market)}. The vault loan was opened at a PriceOracle price of $${usd(oraclePrice)} (above the trigger, so that price requested nothing). Vault borrower \`${VB}\`${WITH_AAVE ? `; Aave borrower \`${AB}\` on pool \`${A.pool}\`` : ""}. After the rounds, both rules were switched off.

| Aggregator round | Protected loan | Chainlink tx (origin) | Lasna tx | Callback | Latency (Base Sepolia) | Result |
|---|---|---|---|---|---|---|
${results.flatMap((x) => [line(x, "vault"), WITH_AAVE ? line(x, "aave") : ""]).filter(Boolean).join("\n")}

Origin senders: ${[...new Set(results.map((x) => x.origin.from))].join(", ")}. Callback senders: ${[...new Set(results.flatMap((x) => [x.vault?.callback?.from, x.aave?.callback?.from]).filter(Boolean))].join(", ")}.
Latency = callback block timestamp − round block timestamp (1 s resolution), with the block distance.
`,
);
log(`results: ${path.relative(process.cwd(), dir)}`);
