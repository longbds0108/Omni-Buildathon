/**
 * Shared helpers for the xlmflow testnet benchmarks.
 *
 * Signers come from the environment, never from the repo:
 *   <ROLE>_PRIVATE_KEY=0x…                       a raw key, or
 *   <ROLE>_ACCOUNT=<foundry keystore name>        a Foundry keystore in ~/.foundry/keystores, unlocked with
 *   <ROLE>_PASSWORD_FILE=/path/to/password        its password file.
 * Roles: OPERATOR (oracle owner: price updates, the comparison keeper and liquidator) and BORROWER (the comparison
 * loans). Keys stay in memory and are never printed.
 *
 * Every link between transactions comes from event data: the price update's tx hash and oracle version are indexed in
 * RepayRequested on Lasna and in AutoRepaid / CallbackSkipped on Base Sepolia. Nothing is matched by time.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, defineChain, http, keccak256, parseAbi, parseAbiItem } from "viem";
import { nonceManager, privateKeyToAccount } from "viem/accounts";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEPLOY = path.join(ROOT, "contracts", "deployments", process.env.DEPLOY_TAG ?? "testnet");
export const M = JSON.parse(fs.readFileSync(path.join(DEPLOY, "manifest.json"), "utf8"));
export const KEEPER_FIXTURE = fs.existsSync(path.join(DEPLOY, "keeper.json")) ? JSON.parse(fs.readFileSync(path.join(DEPLOY, "keeper.json"), "utf8")) : null;

export const BASE_EXPLORER = M.base.explorer ?? "https://sepolia.basescan.org";
export const LASNA_EXPLORER = M.lasna.explorer ?? "https://lasna.reactscan.net";
export const txLink = (chain, hash) => (hash ? `${chain === "lasna" ? LASNA_EXPLORER : BASE_EXPLORER}/tx/${hash}` : "");

const base = defineChain({
  id: M.base.chainId,
  name: M.base.name,
  nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [M.base.rpc] } },
  contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } },
});
const lasna = defineChain({
  id: M.lasna.chainId,
  name: M.lasna.name,
  nativeCurrency: { name: "lREACT", symbol: "lREACT", decimals: 18 },
  rpcUrls: { default: { http: [M.lasna.rpc] } },
});
/** Reads and logs go through the manifest RPC; writes go to the sequencer endpoint for the fastest inclusion. */
export const basePub = createPublicClient({ chain: base, transport: http(M.base.rpc) });
export const baseSend = createPublicClient({ chain: base, transport: http(process.env.BASE_WRITE_RPC ?? "https://sepolia.base.org") });
export const lasnaPub = createPublicClient({ chain: lasna, transport: http(M.lasna.rpc) });

export const oracleAbi = parseAbi([
  "function latest() view returns (uint256 priceE6, uint256 version, uint256 updatedAt)",
  "function setPrice(uint256 priceE6)",
  "event PriceUpdated(uint256 indexed version, uint256 priceE6, uint256 updatedAt)",
]);
export const vaultAbi = parseAbi([
  "struct Position { uint256 collateral; uint256 debt; uint256 reserve; uint256 triggerPriceE6; uint256 maxRepayAmount; uint256 configVersion; bool open; bool enabled; }",
  "function positionOf(address borrower) view returns (Position)",
  "function isLiquidatable(address borrower) view returns (bool)",
  "function openPosition(uint256 collateralAmount, uint256 borrowAmount)",
  "function fundReserve(uint256 amount)",
  "function configureProtection(uint256 triggerPriceE6, uint256 maxRepayAmount, bool enabled)",
  "function repay(uint256 amount)",
  "function closePosition()",
  "function liquidate(address borrower)",
  "function autoRepay(address borrower, uint256 oracleVersion, bytes32 originTxHash) returns (bool)",
  "event AutoRepaid(address indexed borrower, bytes32 indexed originTxHash, uint256 indexed oracleVersion, uint256 priceE6, uint256 amount, uint256 debtBefore, uint256 debtAfter, uint256 reserveBefore, uint256 reserveAfter)",
  "event CallbackSkipped(address indexed borrower, bytes32 indexed originTxHash, uint256 indexed oracleVersion, uint8 reason)",
  "event Liquidated(address indexed borrower, address indexed liquidator, uint256 priceE6, uint256 debtRepaid, uint256 collateralSeized, uint256 collateralReturned, uint256 reserveReturned)",
  "error NotLiquidatable(uint256 ratioBps)",
]);
export const reactiveAbi = parseAbi([
  "function triggerOf(address borrower) view returns (uint256)",
  "event RepayRequested(bytes32 indexed originTxHash, uint256 indexed oracleVersion, address indexed borrower, uint256 priceE6, address recipient)",
]);
export const tokenAbi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function mint(address to, uint256 amount)",
]);
export const SKIP_REASONS = [
  "NoPosition",
  "ProtectionDisabled",
  "StalePrice",
  "AboveTrigger",
  "NotLatestVersion",
  "AlreadyPaid",
  "ConfiguredAfterVersion",
  "NothingToRepay",
  "ReserveEmpty",
  "NoFeed",
  "InvalidFeedAnswer",
  "StaleFeed",
  "NotLatestRound",
  "ConfiguredAfterRound",
];
const AUTO_REPAID = parseAbiItem(
  "event AutoRepaid(address indexed borrower, bytes32 indexed originTxHash, uint256 indexed oracleVersion, uint256 priceE6, uint256 amount, uint256 debtBefore, uint256 debtAfter, uint256 reserveBefore, uint256 reserveAfter)",
);
const SKIPPED = parseAbiItem("event CallbackSkipped(address indexed borrower, bytes32 indexed originTxHash, uint256 indexed oracleVersion, uint8 reason)");
const REQUESTED = parseAbiItem("event RepayRequested(bytes32 indexed originTxHash, uint256 indexed oracleVersion, address indexed borrower, uint256 priceE6, address recipient)");
const PRICE_UPDATED = parseAbiItem("event PriceUpdated(uint256 indexed version, uint256 priceE6, uint256 updatedAt)");

/* ───────── signers ───────── */

/** Decrypts a Web3 Secret Storage v3 keystore (scrypt or pbkdf2, aes-128-ctr), as Foundry writes them. */
function decryptKeystore(json, password) {
  const c = json.crypto ?? json.Crypto;
  const k = c.kdfparams;
  const salt = Buffer.from(k.salt, "hex");
  const dk =
    c.kdf === "scrypt"
      ? crypto.scryptSync(Buffer.from(password), salt, k.dklen, { N: k.n, r: k.r, p: k.p, maxmem: 256 * k.n * k.r })
      : crypto.pbkdf2Sync(Buffer.from(password), salt, k.c, k.dklen, "sha256");
  const ct = Buffer.from(c.ciphertext, "hex");
  const mac = keccak256(Buffer.concat([dk.subarray(16, 32), ct])).slice(2);
  if (mac !== c.mac.toLowerCase()) throw new Error("keystore password does not match");
  const d = crypto.createDecipheriv("aes-128-ctr", dk.subarray(0, 16), Buffer.from(c.cipherparams.iv, "hex"));
  return `0x${Buffer.concat([d.update(ct), d.final()]).toString("hex")}`;
}

const DEFAULTS = {
  OPERATOR: { account: "repay-relay-user", password: path.join(os.homedir(), ".foundry", "repay-relay-user.password") },
  BORROWER: { account: "xlmflow-bench", password: path.join(os.homedir(), ".foundry", "xlmflow-bench.password") },
};

function keyOf(role) {
  const key = process.env[`${role}_PRIVATE_KEY`];
  if (key) return key;
  const name = process.env[`${role}_ACCOUNT`] ?? DEFAULTS[role]?.account;
  const pwFile = process.env[`${role}_PASSWORD_FILE`] ?? DEFAULTS[role]?.password;
  if (!name || !pwFile) throw new Error(`Set ${role}_PRIVATE_KEY, or ${role}_ACCOUNT and ${role}_PASSWORD_FILE`);
  const json = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".foundry", "keystores", name), "utf8"));
  return decryptKeystore(json, fs.readFileSync(pwFile, "utf8").trim());
}
const walletOf = (key) =>
  createWalletClient({ account: privateKeyToAccount(key, { nonceManager }), chain: base, transport: http(process.env.BASE_WRITE_RPC ?? "https://sepolia.base.org") });

/** A wallet client for a role, with a local nonce manager so concurrent sends from one account never collide. */
export function signer(role) {
  return walletOf(keyOf(role));
}

/**
 * `n` throwaway testnet wallets derived from a role's key: keccak256(key ‖ label ‖ i). Deterministic, so a rerun finds
 * the same wallets; nothing is written to disk and no key is printed. Used for multi-borrower fixtures.
 */
export function derivedSigners(role, n, label) {
  const root = keyOf(role);
  const out = [];
  for (let i = 0; i < n; i++) out.push(walletOf(keccak256(`${root}${Buffer.from(`${label}:${i}`).toString("hex")}`)));
  return out;
}

/** Sends a contract write; resolves to the tx hash as soon as the node accepts it. */
export async function write(wallet, address, abi, functionName, args = []) {
  const { request } = await basePub.simulateContract({ account: wallet.account, address, abi, functionName, args });
  return wallet.writeContract({ ...request, gas: request.gas ? (request.gas * 13n) / 10n : undefined });
}
export async function receipt(hash) {
  return baseSend.waitForTransactionReceipt({ hash, pollingInterval: 250, timeout: 120_000 });
}
export async function writeAndWait(wallet, address, abi, functionName, args = []) {
  const hash = await write(wallet, address, abi, functionName, args);
  const r = await receipt(hash);
  if (r.status !== "success") throw new Error(`${functionName} reverted in ${hash}`);
  return r;
}

/* ───────── reads ───────── */

const ts = new Map();
export async function blockTime(client, n) {
  const k = `${client.chain.id}:${n}`;
  if (!ts.has(k)) ts.set(k, Number((await client.getBlock({ blockNumber: BigInt(n) })).timestamp));
  return ts.get(k);
}
export const positionOf = (vault, who) => basePub.readContract({ address: vault, abi: vaultAbi, functionName: "positionOf", args: [who] });
export const latestPrice = () => basePub.readContract({ address: M.base.oracle, abi: oracleAbi, functionName: "latest" });

/** The PriceUpdated log inside a price transaction's receipt. */
export function priceLogOf(r) {
  const l = r.logs.find((x) => x.address.toLowerCase() === M.base.oracle.toLowerCase() && x.topics.length === 2);
  return { version: BigInt(l.topics[1]), block: Number(r.blockNumber), tx: r.transactionHash };
}

/** RepayRequested on Lasna for exactly this origin tx, oracle version and borrower. */
export async function findRequest({ fromBlock, originTx, version, borrower }) {
  const logs = await lasnaPub.getLogs({ address: M.lasna.reactiveRepay, event: REQUESTED, args: { originTxHash: originTx, oracleVersion: version, borrower }, fromBlock: BigInt(fromBlock) });
  if (!logs.length) return null;
  const l = logs[0];
  return { tx: l.transactionHash, block: Number(l.blockNumber), ts: await blockTime(lasnaPub, l.blockNumber) };
}

/** AutoRepaid or CallbackSkipped on Base Sepolia for exactly this origin tx, oracle version and borrower. */
export async function findOutcome({ vault, fromBlock, originTx, version, borrower }) {
  const q = (event) => basePub.getLogs({ address: vault, event, args: { borrower, originTxHash: originTx, oracleVersion: version }, fromBlock: BigInt(fromBlock) });
  const [rep, skip] = await Promise.all([q(AUTO_REPAID), q(SKIPPED)]);
  const l = rep[0] ?? skip[0];
  if (!l) return null;
  const out = { tx: l.transactionHash, block: Number(l.blockNumber), ts: await blockTime(basePub, l.blockNumber), event: l.eventName };
  if (l.eventName === "AutoRepaid") Object.assign(out, { amount: l.args.amount, debtBefore: l.args.debtBefore, debtAfter: l.args.debtAfter, reserveBefore: l.args.reserveBefore, reserveAfter: l.args.reserveAfter });
  else out.reason = SKIP_REASONS[Number(l.args.reason)] ?? `reason ${l.args.reason}`;
  return out;
}

export async function priceLogs(fromBlock, toBlock) {
  return basePub.getLogs({ address: M.base.oracle, event: PRICE_UPDATED, fromBlock: BigInt(fromBlock), toBlock: toBlock === undefined ? undefined : BigInt(toBlock) });
}

/* ───────── vault math, mirrored (all divisions round down) ───────── */

export const valueE6 = (colE18, priceE6) => (colE18 * priceE6) / 10n ** 18n;
export const ratioBps = (colE18, priceE6, debtE6) => (debtE6 === 0n ? null : (valueE6(colE18, priceE6) * 10_000n) / debtE6);
/** What the vault would repay at this price with this position: min(debt − target, reserve, limit), or 0. */
export function plannedRepay(p, priceE6) {
  if (!p.open || !p.enabled || priceE6 > p.triggerPriceE6) return 0n;
  const target = (valueE6(p.collateral, priceE6) * 10_000n) / 15_000n;
  if (p.debt <= target) return 0n;
  const gap = p.debt - target;
  return [gap, p.reserve, p.maxRepayAmount].reduce((a, b) => (b < a ? b : a));
}

/* ───────── formatting and output ───────── */

export const usd = (e6) => (e6 === null || e6 === undefined ? "" : (Number(e6) / 1e6).toFixed(2));
export const pct = (bps) => (bps === null || bps === undefined ? "" : (Number(bps) / 100).toFixed(2));
export function quantile(xs, q) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const i = (s.length - 1) * q;
  const lo = Math.floor(i);
  return s[lo] + (s[Math.ceil(i)] - s[lo]) * (i - lo);
}
export function toCsv(rows) {
  const cols = Object.keys(rows[0] ?? {});
  const cell = (v) => {
    const s = v === null || v === undefined ? "" : typeof v === "bigint" ? v.toString() : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.join(","), ...rows.map((r) => cols.map((c) => cell(r[c])).join(","))].join("\n") + "\n";
}
export const json = (x) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n";
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const now = () => new Date().toISOString();
export function outDir(name) {
  const d = path.join(ROOT, "bench", "results", name);
  fs.mkdirSync(d, { recursive: true });
  return d;
}
