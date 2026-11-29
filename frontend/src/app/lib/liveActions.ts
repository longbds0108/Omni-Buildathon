/**
 * Transactions against the deployed contracts, sent from the connected wallet through wagmi. Any wallet can use the
 * app: claim test tokens, open and protect its own loan, push a stress price (at most ±40% per update), copy the
 * Chainlink price, or liquidate a loan under 120%. Each action resolves to a Result once mined, or to the reason it
 * failed, in plain words.
 */
import { BaseError, ContractFunctionRevertedError, UserRejectedRequestError, type Abi, type Address } from "viem";
import { getAccount, getPublicClient, switchChain, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { erc20Abi, oracleAbi, vaultAbi } from "./abis";
import { fmtMusd, fmtPct, fmtPrice, shortHex } from "./format";
import { CHAINS, manifest } from "./manifest";
import type { Result } from "./sim";
import { wagmiConfig } from "./wagmi";

let onMined: () => void = () => {};
export const setOnMined = (fn: () => void) => void (onMined = fn);
let focusOf: () => string | undefined = () => undefined;
/** The store tells us which loan the pages show, so buttons never act on a loan the user is only looking at. */
export const setFocusSource = (fn: () => string | undefined) => void (focusOf = fn);

const MAX = 2n ** 256n - 1n;
const ok = (message: string): Result => ({ ok: true, message });
const fail = (message: string): Result => ({ ok: false, message });
const when = (ts: bigint) => new Date(Number(ts) * 1000).toLocaleTimeString();

const REVERTS: Record<string, (args: readonly unknown[]) => string> = {
  RatioTooLow: (a) => `Opening ratio would be ${fmtPct(a[0] as bigint)}. It must be at least 160%.`,
  StalePrice: () => "The oracle price is older than 15 minutes. Sync the market price (top bar → Push price) first.",
  InsufficientLiquidity: (a) => `The vault has only ${fmtMusd(a[1] as bigint)} mUSD to lend.`,
  PositionAlreadyOpen: () => "This wallet already has an open position.",
  NoOpenPosition: () => "There is no open position for this wallet.",
  AmountExceedsReserve: (a) => `That is more than the reserve of ${fmtMusd(a[1] as bigint)} mUSD.`,
  AmountExceedsDebt: (a) => `That is more than the debt of ${fmtMusd(a[1] as bigint)} mUSD.`,
  DebtOutstanding: (a) => `Repay the remaining ${fmtMusd(a[0] as bigint)} mUSD before closing.`,
  InvalidConfiguration: () => "Set a trigger price and a repay limit above zero before enabling protection.",
  NotLiquidatable: (a) => `This loan is at ${fmtPct(a[0] as bigint)}. Liquidation needs a ratio under 120%.`,
  ZeroAmount: () => "Enter an amount above zero.",
  ZeroPrice: () => "The oracle only accepts a positive price.",
  MoveTooLarge: (a) => {
    const from = a[0] as bigint;
    return `A stress price may move at most 40% per update: between ${fmtPrice((from * 6n) / 10n)} and ${fmtPrice((from * 14n) / 10n)}. Step down in two updates.`;
  },
  FeedStale: () => "Chainlink has not updated ETH/USD in the last 24 hours.",
  FeedInvalid: () => "Chainlink returned an invalid price.",
  NoFeed: () => "This oracle has no Chainlink feed.",
  ClaimTooSoon: (a) => `This wallet already claimed test tokens. Try again after ${when(a[0] as bigint)}.`,
  OwnableUnauthorizedAccount: () => "Only the oracle owner can do that.",
  ERC20InsufficientAllowance: () => "Approve the token for the vault first.",
  ERC20InsufficientBalance: () => "Not enough tokens in the wallet. Claim test tokens on the Position page.",
};

function explain(e: unknown): string {
  if (e instanceof BaseError) {
    if (e.walk((x) => x instanceof UserRejectedRequestError)) return "You rejected the request in your wallet.";
    const rev = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
    const name = rev?.data?.errorName;
    if (name && REVERTS[name]) return REVERTS[name](rev?.data?.args ?? []);
    if (name) return `The contract rejected the call: ${name}.`;
    return e.shortMessage.split("\n")[0];
  }
  return (e as Error)?.message?.split("\n")[0] ?? "Transaction failed.";
}

type Req = { address: Address; abi: Abi; functionName: string; args?: readonly unknown[] };

async function prepare(ownLoan: boolean): Promise<{ account: Address } | Result> {
  const m = manifest;
  if (!m) return fail("No deployment loaded.");
  const acct = getAccount(wagmiConfig);
  if (!acct.address) return fail("Connect a wallet first.");
  const focus = focusOf();
  if (ownLoan && focus && focus.toLowerCase() !== acct.address.toLowerCase())
    return fail(`You are viewing ${shortHex(focus)}. These buttons act on your own loan: choose "Your wallet" in the sidebar first.`);
  if (acct.chainId !== m.base.chainId) {
    try {
      await switchChain(wagmiConfig, { chainId: m.base.chainId });
    } catch {
      return fail(`Switch your wallet to ${CHAINS.base.name} first.`);
    }
  }
  return { account: acct.address };
}

async function sendOne(account: Address, label: string, req: Req): Promise<Result> {
  const m = manifest!;
  try {
    // Estimate first: a revert surfaces here with its reason, before the wallet asks for a signature. The 30% margin
    // covers estimates taken against the previous block (a node can price an SSTORE of the same timestamp as a no-op).
    const client = getPublicClient(wagmiConfig, { chainId: m.base.chainId });
    if (!client) return fail(`No RPC for ${CHAINS.base.name}.`);
    const gas = await client.estimateContractGas({ ...req, account } as never);
    const hash = await writeContract(wagmiConfig, { ...req, chainId: m.base.chainId, gas: (gas * 13n) / 10n } as never);
    const receipt = await waitForTransactionReceipt(wagmiConfig, { hash, chainId: m.base.chainId });
    onMined();
    return receipt.status === "success" ? ok(`${label} · confirmed in ${shortHex(hash)}`) : fail(`${label} reverted (${shortHex(hash)}).`);
  } catch (e) {
    return fail(explain(e));
  }
}

async function send(label: string, req: Req, ownLoan = true): Promise<Result> {
  const p = await prepare(ownLoan);
  if ("ok" in p) return p;
  return sendOne(p.account, label, req);
}

const vault = () => manifest!.base.vault;

export const liveActions = {
  /** The oracle owner may set any price; every other wallet runs a bounded stress test. */
  pushPrice: async (priceE6: bigint) => {
    const p = await prepare(false);
    if ("ok" in p) return p;
    const m = manifest!;
    const client = getPublicClient(wagmiConfig, { chainId: m.base.chainId });
    const owner = await client?.readContract({ address: m.base.oracle, abi: oracleAbi, functionName: "owner" }).catch(() => null);
    const isOwner = !!owner && owner.toLowerCase() === p.account.toLowerCase();
    return sendOne(p.account, `Price ${fmtPrice(priceE6)} pushed`, {
      address: m.base.oracle,
      abi: oracleAbi,
      functionName: isOwner ? "setPrice" : "pushPrice",
      args: [priceE6],
    });
  },
  syncPrice: () => send("Market price copied from Chainlink ETH/USD", { address: manifest!.base.oracle, abi: oracleAbi, functionName: "syncFromFeed" }, false),
  /** Two faucet claims: 2 mCOL and 2,000 mUSD, once per hour per wallet. */
  claimTokens: async () => {
    const p = await prepare(false);
    if ("ok" in p) return p;
    const m = manifest!;
    const a = await sendOne(p.account, "2 mCOL claimed", { address: m.base.collateral, abi: erc20Abi as unknown as Abi, functionName: "claim" });
    if (!a.ok) return a;
    const b = await sendOne(p.account, "2,000 mUSD claimed", { address: m.base.musd, abi: erc20Abi as unknown as Abi, functionName: "claim" });
    return b.ok ? ok("Test tokens claimed: 2 mCOL and 2,000 mUSD.") : b;
  },
  approve: (token: "collateral" | "musd") =>
    send(
      `${token === "collateral" ? "mCOL" : "mUSD"} approved`,
      {
        address: token === "collateral" ? manifest!.base.collateral : manifest!.base.musd,
        abi: erc20Abi as unknown as Abi,
        functionName: "approve",
        args: [vault(), MAX],
      },
      false,
    ),
  openPosition: (colE18: bigint, borrowE6: bigint) => send("Position opened", { address: vault(), abi: vaultAbi, functionName: "openPosition", args: [colE18, borrowE6] }),
  fundReserve: (a: bigint) => send(`Reserve funded with ${fmtMusd(a)} mUSD`, { address: vault(), abi: vaultAbi, functionName: "fundReserve", args: [a] }),
  withdrawReserve: (a: bigint) => send(`Withdrew ${fmtMusd(a)} mUSD`, { address: vault(), abi: vaultAbi, functionName: "withdrawReserve", args: [a] }),
  configureProtection: (triggerE6: bigint, maxRepayE6: bigint, enabled: boolean) =>
    send(enabled ? `Protection on at ${fmtPrice(triggerE6)}` : "Protection off", {
      address: vault(),
      abi: vaultAbi,
      functionName: "configureProtection",
      args: [triggerE6, maxRepayE6, enabled],
    }),
  repay: (a: bigint) => send(`Repaid ${fmtMusd(a)} mUSD`, { address: vault(), abi: vaultAbi, functionName: "repay", args: [a] }),
  closePosition: () => send("Position closed", { address: vault(), abi: vaultAbi, functionName: "closePosition" }),
  /** Approves mUSD first when needed, then repays the whole debt and takes the collateral + 5%. */
  liquidate: async (borrower: Address) => {
    const p = await prepare(false);
    if ("ok" in p) return p;
    const m = manifest!;
    const client = getPublicClient(wagmiConfig, { chainId: m.base.chainId });
    const allowance = (await client?.readContract({ address: m.base.musd, abi: erc20Abi, functionName: "allowance", args: [p.account, m.base.vault] })) ?? 0n;
    if (allowance < 10n ** 36n) {
      const a = await sendOne(p.account, "mUSD approved", { address: m.base.musd, abi: erc20Abi as unknown as Abi, functionName: "approve", args: [m.base.vault, MAX] });
      if (!a.ok) return a;
    }
    return sendOne(p.account, `Liquidated ${shortHex(borrower)}`, { address: m.base.vault, abi: vaultAbi, functionName: "liquidate", args: [borrower] });
  },
};
