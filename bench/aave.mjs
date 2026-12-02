#!/usr/bin/env node
/**
 * External lending demo: protect a real Aave V3 position on Base Sepolia with the unchanged Reactive loop.
 *
 * Needs the Aave fixture (contracts/script/DeployAave.s.sol, STEP=1..4 → deployments/testnet/aave.json).
 * One derived testnet wallet:
 *   1. wraps ETH into WETH and supplies it to the Aave V3 Base Sepolia pool,
 *   2. borrows USDC down to a health factor of about 1.30,
 *   3. deposits part of the borrowed USDC as its xlmflow reserve and sets a trigger on the xlmflow PriceOracle,
 * then the oracle owner pushes $1,800 (above the trigger) and $1,650 (at or under it). The run follows
 * PriceUpdated → RepayRequested (the Aave route's ReactiveRepay on Lasna) → callback → AaveAutoRepaid, and reads the
 * debt and health factor back from Aave itself.
 *
 * Output: bench/results/<date>-aave/{run.json, summary.md}
 */
import fs from "node:fs";
import path from "node:path";
import { parseAbi, parseAbiItem } from "viem";
import { M, ROOT, basePub, blockTime, derivedSigners, json, lasnaPub, now, oracleAbi, outDir, priceLogOf, receipt, signer, sleep, txLink, writeAndWait } from "./lib.mjs";

const A = JSON.parse(fs.readFileSync(path.join(ROOT, "contracts", "deployments", process.env.DEPLOY_TAG ?? "testnet", "aave.json"), "utf8"));
const WETH = "0x4200000000000000000000000000000000000006";
const E6 = 1_000_000n;
const SUPPLY_WEI = BigInt(process.env.AAVE_SUPPLY_WEI ?? 3_000_000_000_000_000n); // 0.003 WETH
const TARGET_START_HF = 1.3;
const TRIGGER = 1_700n * E6;
const ABOVE = 1_800n * E6;
const DROP = 1_650n * E6;

const poolAbi = parseAbi([
  "function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode)",
  "function borrow(address asset, uint256 amount, uint256 interestRateMode, uint16 referralCode, address onBehalfOf)",
  "function getUserAccountData(address user) view returns (uint256 totalCollateralBase, uint256 totalDebtBase, uint256 availableBorrowsBase, uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor)",
]);
const wethAbi = parseAbi(["function deposit() payable", "function approve(address, uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const erc20 = parseAbi(["function approve(address, uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const aaveOracleAbi = parseAbi(["function getAssetPrice(address) view returns (uint256)"]);
const protAbi = parseAbi([
  "function configureProtection(uint256 triggerPriceE6, uint256 maxRepayAmount, bool enabled)",
  "function fundReserve(uint256 amount)",
  "function ruleOf(address) view returns ((uint256 triggerPriceE6, uint256 maxRepayAmount, uint256 reserve, uint256 configVersion, bool enabled))",
]);
const REQ = parseAbiItem("event RepayRequested(bytes32 indexed originTxHash, uint256 indexed oracleVersion, address indexed borrower, uint256 priceE6, address recipient)");
const REPAID = parseAbiItem("event AaveAutoRepaid(address indexed borrower, bytes32 indexed originTxHash, uint256 indexed oracleVersion, uint256 amount, uint256 debtBefore, uint256 debtAfter)");
const HF = parseAbiItem("event HealthFactorUpdated(address indexed borrower, uint256 indexed oracleVersion, uint256 healthFactorBefore, uint256 healthFactorAfter, uint256 reserveAfter)");
const SKIP = parseAbiItem("event CallbackSkipped(address indexed borrower, bytes32 indexed originTxHash, uint256 indexed oracleVersion, uint8 reason)");
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
const hf = (x) => (Number(x) / 1e18).toFixed(4);
const usdc = (x) => (Number(x) / 1e6).toFixed(6);

const op = signer("OPERATOR");
const [bw] = derivedSigners("BORROWER", 1, "xlmflow-aave");
const B = bw.account.address;
const account = () => basePub.readContract({ address: A.pool, abi: poolAbi, functionName: "getUserAccountData", args: [B] });
const debtOf = () => basePub.readContract({ address: A.usdcVariableDebt, abi: erc20, functionName: "balanceOf", args: [B] });

const started = now();
log(`Aave demo: borrower ${B}, pool ${A.pool}, protector ${A.protector}, ReactiveRepay (Aave route) ${A.reactiveRepay}`);

// 1–3. Open the Aave position once (a rerun reuses it).
let acct = await account();
if (acct[1] === 0n) {
  if ((await basePub.getBalance({ address: B })) < SUPPLY_WEI + 300_000_000_000_000n) await receipt(await op.sendTransaction({ to: B, value: SUPPLY_WEI + 400_000_000_000_000n }));
  if ((await basePub.readContract({ address: WETH, abi: wethAbi, functionName: "balanceOf", args: [B] })) < SUPPLY_WEI) await receipt(await bw.writeContract({ address: WETH, abi: wethAbi, functionName: "deposit", value: SUPPLY_WEI }));
  await writeAndWait(bw, WETH, wethAbi, "approve", [A.pool, SUPPLY_WEI]);
  await writeAndWait(bw, A.pool, poolAbi, "supply", [WETH, SUPPLY_WEI, B, 0]);
  acct = await account();
  const usdcPrice = await basePub.readContract({ address: A.aaveOracle, abi: aaveOracleAbi, functionName: "getAssetPrice", args: [A.usdc] });
  const debtBase = (acct[0] * acct[3] * 100n) / (10_000n * BigInt(Math.round(TARGET_START_HF * 100)));
  const borrow = (debtBase * E6) / usdcPrice;
  await writeAndWait(bw, A.pool, poolAbi, "borrow", [A.usdc, borrow, 2n, 0, B]);
  log(`supplied ${Number(SUPPLY_WEI) / 1e18} WETH, borrowed ${usdc(borrow)} USDC`);
}
acct = await account();
const rule = await basePub.readContract({ address: A.protector, abi: protAbi, functionName: "ruleOf", args: [B] });
if (!rule.enabled) {
  const bal = await basePub.readContract({ address: A.usdc, abi: erc20, functionName: "balanceOf", args: [B] });
  const reserve = bal / 2n;
  await writeAndWait(bw, A.usdc, erc20, "approve", [A.protector, reserve]);
  await writeAndWait(bw, A.protector, protAbi, "fundReserve", [reserve]);
  await writeAndWait(bw, A.protector, protAbi, "configureProtection", [TRIGGER, reserve, true]);
}
for (let i = 0; ; i++) {
  const t = await lasnaPub.readContract({ address: A.reactiveRepay, abi: parseAbi(["function triggerOf(address) view returns (uint256)"]), functionName: "triggerOf", args: [B] });
  if (t === TRIGGER) break;
  if (i > 90) throw new Error("the Aave route was not mirrored on Lasna");
  await sleep(2000);
}
log("rule mirrored on Lasna");

// 4. Above the trigger, then at or under it.
await writeAndWait(op, M.base.oracle, oracleAbi, "setPrice", [ABOVE]);
await sleep(4000);
const before = { account: await account(), debt: await debtOf(), rule: await basePub.readContract({ address: A.protector, abi: protAbi, functionName: "ruleOf", args: [B] }) };
const lasnaFrom = (await lasnaPub.getBlockNumber()) - 5n;
const rc = await receipt(await op.writeContract({ address: M.base.oracle, abi: oracleAbi, functionName: "setPrice", args: [DROP], gas: 120_000n }));
const origin = priceLogOf(rc);
origin.ts = await blockTime(basePub, origin.block);
log(`price $${Number(DROP) / 1e6} v${origin.version} ${origin.tx}`);

let req;
let out;
let hfEv;
let skip;
for (let i = 0; i < 120; i++) {
  req ??= (await lasnaPub.getLogs({ address: A.reactiveRepay, event: REQ, args: { originTxHash: origin.tx, oracleVersion: origin.version, borrower: B }, fromBlock: lasnaFrom }))[0];
  out ??= (await basePub.getLogs({ address: A.protector, event: REPAID, args: { borrower: B, originTxHash: origin.tx, oracleVersion: origin.version }, fromBlock: BigInt(origin.block) }))[0];
  skip ??= (await basePub.getLogs({ address: A.protector, event: SKIP, args: { borrower: B, originTxHash: origin.tx, oracleVersion: origin.version }, fromBlock: BigInt(origin.block) }))[0];
  if (out || skip) break;
  await sleep(1000);
}
if (out) hfEv = (await basePub.getLogs({ address: A.protector, event: HF, args: { borrower: B, oracleVersion: origin.version }, fromBlock: BigInt(origin.block) }))[0];
const after = { account: await account(), debt: await debtOf(), rule: await basePub.readContract({ address: A.protector, abi: protAbi, functionName: "ruleOf", args: [B] }) };
const cbReceipt = out ? await basePub.getTransactionReceipt({ hash: out.transactionHash }) : null;
const cb = out ? { tx: out.transactionHash, block: Number(out.blockNumber), ts: await blockTime(basePub, out.blockNumber), from: cbReceipt.from, to: cbReceipt.to, status: cbReceipt.status } : null;
const result = {
  started,
  finished: now(),
  protocol: "Aave V3 (official Base Sepolia market, bgd-labs/aave-address-book AaveV3BaseSepolia)",
  addresses: { ...A, borrower: B, xlmflowOracle: M.base.oracle },
  position: { collateral: "WETH", supplied: SUPPLY_WEI, debtAsset: "USDC (variable)" },
  trigger: TRIGGER,
  origin: { ...origin, link: txLink("base", origin.tx) },
  request: req ? { tx: req.transactionHash, block: Number(req.blockNumber), link: txLink("lasna", req.transactionHash) } : null,
  callback: cb ? { ...cb, link: txLink("base", cb.tx), blocks: cb.block - origin.block, seconds: cb.ts - origin.ts } : null,
  skipped: skip ? { reason: Number(skip.args.reason), tx: skip.transactionHash } : null,
  event: out ? { amount: out.args.amount, debtBefore: out.args.debtBefore, debtAfter: out.args.debtAfter } : null,
  healthFactor: hfEv ? { before: hfEv.args.healthFactorBefore, after: hfEv.args.healthFactorAfter, reserveAfter: hfEv.args.reserveAfter } : null,
  aaveBefore: { totalCollateralBase: before.account[0], totalDebtBase: before.account[1], healthFactor: before.account[5], variableDebt: before.debt, reserve: before.rule.reserve },
  aaveAfter: { totalCollateralBase: after.account[0], totalDebtBase: after.account[1], healthFactor: after.account[5], variableDebt: after.debt, reserve: after.rule.reserve },
};
const dir = outDir(`${started.slice(0, 10)}-aave${process.env.RUN_SUFFIX ?? ""}`);
fs.writeFileSync(path.join(dir, "run.json"), json(result));
const link = (c, h) => (h ? `[${h.slice(0, 10)}…](${txLink(c, h)})` : "—");
fs.writeFileSync(
  path.join(dir, "summary.md"),
  `# xlmflow protecting an Aave V3 position, ${started.slice(0, 10)}

Protocol: Aave V3, official Base Sepolia market (pool \`${A.pool}\`, from bgd-labs/aave-address-book \`AaveV3BaseSepolia\`). Collateral WETH, debt USDC (variable). Borrower \`${B}\` (a throwaway testnet wallet).
xlmflow: AaveProtector \`${A.protector}\`, ReactiveRepay for this route \`${A.reactiveRepay}\` (Lasna), RepayReceiver \`${A.receiver}\`: the same ReactiveRepay and RepayReceiver code as the main deployment, unchanged.

Price signal: the xlmflow PriceOracle \`${M.base.oracle}\` (owner pushes $${Number(ABOVE) / 1e6} then $${Number(DROP) / 1e6}; trigger $${Number(TRIGGER) / 1e6}). Aave's own valuation uses its oracle (Chainlink ETH/USD on testnet), which this stress price does not move: the demo shows the authenticated callback repaying the Aave debt and raising the Aave health factor, not an Aave-side price crash.

| Step | Chain | Result | Tx |
|---|---|---|---|
| PriceUpdated v${origin.version}, $${Number(DROP) / 1e6} | Base Sepolia | at or under the $${Number(TRIGGER) / 1e6} trigger | ${link("base", origin.tx)} |
| RepayRequested (origin tx, version, borrower) | Reactive Lasna | the Aave route's ReactiveRepay decided to repay | ${link("lasna", req?.transactionHash)} |
| Callback → AaveProtector → Pool.repay(onBehalfOf) | Base Sepolia | ${out ? `repaid **${usdc(out.args.amount)} USDC**: variable debt ${usdc(out.args.debtBefore)} → ${usdc(out.args.debtAfter)}; health factor **${hf(hfEv?.args.healthFactorBefore ?? 0n)} → ${hf(hfEv?.args.healthFactorAfter ?? 0n)}**; +${cb.block - origin.block} blocks / ${cb.ts - origin.ts} s; sent by ${cb.from} to the callback proxy` : skip ? `skipped, reason ${skip.args.reason}` : "no callback within 120 s"} | ${link("base", out?.transactionHash ?? skip?.transactionHash)} |

Read back from Aave (\`getUserAccountData\`, variable debt token): health factor ${hf(before.account[5])} → ${hf(after.account[5])}, debt ${usdc(before.debt)} → ${usdc(after.debt)} USDC, xlmflow reserve ${usdc(before.rule.reserve)} → ${usdc(after.rule.reserve)} USDC.
`,
);
log(out ? `repaid ${usdc(out.args.amount)} USDC; HF ${hf(before.account[5])} → ${hf(after.account[5])}` : skip ? `skipped (${skip.args.reason})` : "no callback");
log(`results: ${path.relative(process.cwd(), dir)}`);
