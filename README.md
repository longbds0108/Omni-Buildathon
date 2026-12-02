# xlmflow

**xlmflow** stands for **cross-chain (X) Loan Margin flow**: when the collateral price crashes, a reactive contract on Reactive Lasna repays part of each protected loan on Base Sepolia from the borrower's own reserve, back to a 150% ratio, before anyone can liquidate it. No bot, no keeper, no clicks.

Built for the Reactive Omni Buildathon, track **Every Second Counts**.

## For judges

[![forge test](https://github.com/longbds0108/Omni-Buildathon/actions/workflows/test.yml/badge.svg)](https://github.com/longbds0108/Omni-Buildathon/actions/workflows/test.yml)

One Chainlink ETH/USD round repaid two loans, one in the xlmflow vault and one on Aave V3, **with no transaction from us** (aggregator round 299735, $1,678.53, 2 Dec 2026, current deployment). The origin is a `transmit` from Chainlink's transmitter `0xC1d6…A2c6`: [0x976efe96…](https://sepolia.basescan.org/tx/0x976efe96997c8e56d32bed2d5abf81bd322d6355975bcc9ed8301052b9880696).

| Loop | Reactive Lasna (`RepayRequested`) | Callback on Base Sepolia | Result | Round → callback |
|---|---|---|---|---|
| Vault | [0x9149ff1d…](https://lasna.reactscan.net/tx/0x9149ff1de61e27ea68d4101f2903f48bb2ec13dae23e12efabee7d32c00a0b27) | [0x2b0143d5…](https://sepolia.basescan.org/tx/0x2b0143d59706a441340063c3e111c9ef886dc1b1600e8ae52076f118a2bc30ef) | 37.98 mUSD repaid from the reserve, ratio 145.07% → 150.00% | **7 blocks / 1 s** |
| Aave V3 | [0x6e2b8d7b…](https://lasna.reactscan.net/tx/0x6e2b8d7bce482c9732019182903dd78419bc5435268b3ed6c0fdbbed61b96439) | [0x002e70a4…](https://sepolia.basescan.org/tx/0x002e70a48f8fdd89af25fef635b3fa49ac398a821aa89923824df4327a3d6eaf) | 0.436 USDC of variable debt repaid, health factor 1.30 → 1.50 | **9 blocks / 1 s** |

- **Latency, origin event → callback** (Base Sepolia block distance and block timestamps): p50 6 blocks / 1 s, p95 7.1 blocks / 2 s over 19 stress-price loops, 0 timeouts. Chainlink rounds: 6 callbacks over 3 rounds, 5–9 blocks each.
- **Against a polling keeper** running the same repay: first repay p50 1.5 s (Reactive) vs 5 s (keeper); the keeper's loan was liquidated in 4 of 12 runs, the Reactive loan in none.
- **Tests:** 70 Foundry tests, run by [CI](.github/workflows/test.yml) on every push.
- **Details:** [Verify it in two minutes](#verify-it-in-two-minutes) · [Latency](#latency) · [keeper comparison](bench/results/2026-12-02-compare-grid/summary.md) · [Chainlink rounds](bench/results/2026-12-02-chainlink/summary.md) · [demo video (2:35)](https://github.com/longbds0108/Omni-Buildathon/raw/main/media/xlmflow-demo.mp4) · docs `/docs/` and dashboard `/app/` in the app

```
Base Sepolia (84532)                          Reactive Lasna (5318007)                Base Sepolia (84532)
Chainlink ETH/USD aggregator                  ReactiveRepay.react()   ──callbacks──▶ callback proxy (proxy + injected sender)
 ──AnswerUpdated(answer, round)──────────▶     onlySystem, own checks                 → RepayReceiver.executeRepayFromFeed
   a Chainlink round: no tx from us             per source; mirrors every               → LendingVault.autoRepayFromFeed × batch
PriceOracle ──PriceUpdated(version)──────▶     borrower's trigger; once per              (re-reads the Chainlink proxy)
   stress push / owner reset                    round or version: every borrower     → RepayReceiver.executeRepay
LendingVault ──RouteUpdated(borrower,    ▶     with price ≤ trigger, 8 per callback    → LendingVault.autoRepay × batch
               trigger, active)                                                      → AutoRepaid / CallbackSkipped
```

Each run is joined across chains by **price id + origin tx hash + borrower**: the price id is the Chainlink proxy round id ((phaseId << 64) | aggregator round, always ≥ 2^64) for `AnswerUpdated`, or the oracle version for `PriceUpdated`. `AnswerUpdated` or `PriceUpdated` → `RepayRequested` → `AutoRepaid` or `CallbackSkipped`.

## One price update, nine loans, two callbacks (2 Dec 2026)

On the 29 Nov deployment (archived, see [Testnet deployment](#testnet-deployment-live)). Each run: ten fixture loans in the production vault, 1 mCOL against 1,100 mUSD, every rule mirrored on Lasna (`triggerOf`) before the price moves; then **one** price update from $1,900 to $1,500. Nine loans are eligible; ReactiveRepay cuts a batch every 8 borrowers, so the same update produces **two callbacks**. All transactions are linked by origin tx hash + oracle version + borrower; callbacks are sent by Reactive's callback operator through the callback proxy.

| Run | Price update (Base Sepolia) | Lasna tx (9 × RepayRequested) | Callback #1 | Callback #2 | Loans passing every check |
|---|---|---|---|---|---|
| 1 | v56 [0x28fa7af7…](https://sepolia.basescan.org/tx/0x28fa7af783e996dd76db7da5fddf1f041837038f5fa96a93bbb5b247e8e3e97e) | [0xe0c381da…](https://lasna.reactscan.net/tx/0xe0c381da9858f684118b8f91ed3e2c5b772a4a84fce86af828b821f24462fe7a) | [0x4f813885…](https://sepolia.basescan.org/tx/0x4f813885265325a59b01fb0839c2bff1e0a5399ef20c9b06cc0d612ebde42bce) 8 loans, +8 blocks / 2 s | [0xa8e2523c…](https://sepolia.basescan.org/tx/0xa8e2523cf0d38a732af24ce02e80d3888d7fd42c1d3461d110dfa504fb4ec27a) 1 loan, +9 blocks / 2 s | 10/10 |
| 2 | v58 [0xaccc5511…](https://sepolia.basescan.org/tx/0xaccc551138d24d9bc8adf449d97e056a2dbd1c8c83a063fbe6504d9c3e3e578f) | [0x1bbd6050…](https://lasna.reactscan.net/tx/0x1bbd60502efb67609e4d138d4be5016f0262c138d6b2b3647de9cb3fa8c9c800) | [0xc8a5ce4d…](https://sepolia.basescan.org/tx/0xc8a5ce4d732fa979723fb6f2bee332101d017ad82ec9afcdec0e720da0757a07) 8 loans, +3 blocks / 1 s | [0xab6c9fd9…](https://sepolia.basescan.org/tx/0xab6c9fd914a229190fa6efe3597b71e5d6bba222ba9f4db54fcfd9a11da0f2af) 1 loan, +4 blocks / 1 s | 10/10 |
| 3 | v60 [0x39c5fb90…](https://sepolia.basescan.org/tx/0x39c5fb901dde9e7ccd049747f1e56df14a5456b7d02097c313b442bd72c30bc4) | [0xe3e9ec34…](https://lasna.reactscan.net/tx/0xe3e9ec34554ac08266d4ca0c73505b18c0145e9a7089e11ae4833a361b156f2f) | [0xdc76a62d…](https://sepolia.basescan.org/tx/0xdc76a62d5ac26fa00ce0434cb0ce10f125058322e2e940f169335d8ebf011e8a) 8 loans, +7 blocks / 2 s | [0x01eee81e…](https://sepolia.basescan.org/tx/0x01eee81e00db05baa9d8647ea35498050e8978451591309cc4512f493251e353) 1 loan, +8 blocks / 2 s | 10/10 |

Every run, every loan (identical in all three runs; [per-loan table with explorer links](bench/results/2026-12-02-multi/summary.md), [borrowers.csv](bench/results/2026-12-02-multi/borrowers.csv)):

| Loans | Trigger | Reserve | Cap | Repaid | Debt | Ratio at $1,500 | Reserve after |
|---|---|---|---|---|---|---|---|
| 7 | $1,600 | 300 | 300 | 100 | 1,100 → 1,000 | 136.36% → 150.00% | 200 |
| 1, reserve-limited | $1,600 | 40 | 300 | **40** (the whole reserve) | 1,100 → 1,060 | 136.36% → 141.50% | 0 |
| 1, cap-limited | $1,600 | 300 | 60 | **60** | 1,100 → 1,040 | 136.36% → 144.23% | 240 |
| 1, out of trigger | $1,400 | 300 | 300 | none: in no request and no callback | 1,100 → 1,100 | 136.36% → 136.36% | 300 |

Checked per loan from the receipts and the contract state: requested and answered exactly once, repay = min(gap to 150%, reserve, cap), debt and reserve moved by exactly the repay, no reserve overdrawn; the short reserve did not change anyone else's repay. If Basescan shows a bot check, the same Base Sepolia transactions are on Blockscout, e.g. run 1: [price](https://base-sepolia.blockscout.com/tx/0x28fa7af783e996dd76db7da5fddf1f041837038f5fa96a93bbb5b247e8e3e97e), [callback #1](https://base-sepolia.blockscout.com/tx/0x4f813885265325a59b01fb0839c2bff1e0a5399ef20c9b06cc0d612ebde42bce), [callback #2](https://base-sepolia.blockscout.com/tx/0xa8e2523cf0d38a732af24ce02e80d3888d7fd42c1d3461d110dfa504fb4ec27a).

**Keeper comparison, 12 more repetitions** ([summary](bench/results/2026-12-02-compare-grid/summary.md), schedule published before the first drop in [schedule.json](bench/results/2026-12-02-compare-grid/schedule.json)). Same two-loan setup as below (identical start, same oracle and price path, same `autoRepay`), keeper polling 2 s and 12 s, polling phase 0.25 and 0.75, and 6 s or 15 s between the drops:

| Keeper config | Runs | Reactive loan above 120% at drop 2 | Keeper loan above 120% at drop 2 | Keeper loan liquidated (receipt confirmed) |
|---|---|---|---|---|
| 2 s, phase 0.25, 6 s gap | 2 | 2/2 | 0/2 | 2 |
| 12 s, phase 0.25, 6 s gap | 2 | 2/2 | 0/2 | 2 |
| 2 s or 12 s, phase 0.75, 6 s gap | 4 | 4/4 | 4/4 | 0 |
| 2 s or 12 s, either phase, 15 s gap | 4 | 4/4 | 4/4 | 0 |
| **All** | **12** | **12/12** | **8/12** | **4** |

First repay after drop 1, measured the same way for both (repay block − drop 1 block, Base Sepolia): Reactive p50 7.5 blocks / 1.5 s, p95 9 blocks / 2 s (12 samples); keeper p50 23.5 blocks / 5 s, p95 43.2 blocks / 8.2 s (8 samples; the 4 liquidated runs have none). Linear interpolation on small samples. With a 6 s gap, even a 2 s keeper lost the loan when its first poll came 1.5 s after the drop; with a 15 s gap every keeper kept up. No Reactive loan was ever liquidatable.

**Keeper implementation** (`startKeeper` in `bench/compare.mjs`). A loop in the benchmark's own Node process, on a clock fixed before the drops: one poll every *period* seconds, the first after drop 1 at (1 − phase) × period after drop 1 is sent; polls run one at a time, so a slow poll delays the next. Each poll makes two HTTP JSON-RPC calls to the read endpoint (the manifest RPC, `https://base-sepolia-rpc.publicnode.com`): `eth_blockNumber`, then `eth_getLogs` for `PriceUpdated` on the oracle from the block after the previous poll to that head. No websocket, no `eth_subscribe`, no mempool watching. It looks only at the newest log; if that version is new and its price is at or under the trigger, it calls viem's `writeContract` for `autoRepay(borrower, version, originTxHash)` on the keeper vault with a fixed 300,000 gas limit and no simulation. viem then makes four calls in sequence to the write endpoint (`BASE_WRITE_RPC`, default `https://sepolia.base.org`): the pending nonce (`eth_getTransactionCount`), the latest block and `eth_maxPriorityFeePerGas` for EIP-1559 fees, then `eth_sendRawTransaction` of the transaction it signed locally with the operator key. The keeper does not wait for a receipt or any confirmation: it records the hash, never resends a version it has sent, and goes on polling. Its repay time is read afterwards from the block of the vault's `AutoRepaid` event.

**Why a 2 s keeper shows about 5 s.** In all seven 2 s runs (one in the first comparison, six in the grid), the two polls in the first 0.5–3.5 s after drop 1 was sent found no new `PriceUpdated`; the third poll, 4.5–5.5 s after the send, sent the repay. In the five of those runs where the loan was not liquidated first, the repay landed 23–27 blocks (5 s by block timestamps) after drop 1's block. The 2 s period is only the wait between polls. The rest is the time until drop 1's log is returned by `eth_getLogs` on the read endpoint, then four sequential calls to build and send the keeper's transaction, then its inclusion. The bench records when each poll started, but not the head block it saw or when the keeper's transaction was accepted, so it cannot split the 5 s further.

**External lending: an Aave V3 position** ([summary](bench/results/2026-12-02-aave/summary.md)). The official Aave V3 Base Sepolia market (pool `0x8bAB6d1b75f19e9eD9fCe8b9BD338844fF79aE27`, from bgd-labs/aave-address-book). A throwaway wallet supplied 0.003 WETH and borrowed USDC to a health factor of 1.30, set a $1,700 trigger on the xlmflow PriceOracle and deposited a USDC reserve into `AaveProtector` (`contracts/src/integrations/AaveProtector.sol`), which reuses the unchanged ReactiveRepay and RepayReceiver code.

| Step | Chain | What the chain shows | Tx |
|---|---|---|---|
| `PriceUpdated` v98, $1,650 | Base Sepolia | at or under the $1,700 trigger | [0x3c11d5b6…](https://sepolia.basescan.org/tx/0x3c11d5b63f1fbf23dcdf1517601cdfea568a3482e7a1d7fa00a7c23f246b5684) |
| `RepayRequested` | Reactive Lasna | the Aave route's ReactiveRepay `0x1F8A…7120` | [0x0357d17e…](https://lasna.reactscan.net/tx/0x0357d17e95d7afe731a4dee54fb86d3467e06f07a671a4b5dd600bd66850307f) |
| Callback → `Pool.repay(USDC, onBehalfOf = borrower)` | Base Sepolia | Aave's own `Repay` event: **0.436112 USDC** repaid by AaveProtector for the borrower; variable debt 3.270829 → 2.834717 USDC; health factor **1.30 → 1.50** (read back with `getUserAccountData`); 8 blocks after the price | [0x5b383585…](https://sepolia.basescan.org/tx/0x5b383585f50ef812f330059d9487a3a4907b9fd3447857dfbdc8bed9a705b918) |

This run used the stress path: the trigger was a PriceOracle price, which Aave's own valuation does not see. The Chainlink path uses the price Aave uses: `AaveOracle.getSourceOfAsset(WETH)` on Base Sepolia returns the same Chainlink ETH/USD proxy `0x4aDC…7cb1` that `AaveProtector.autoRepayFromFeed` re-reads ([docs/chainlink-source.md](docs/chainlink-source.md)). On a Chainlink round, the Aave loan was repaid from 1.30 back to 1.50 with no price transaction from us (see [Verify it in two minutes](#verify-it-in-two-minutes)).

## Verify it in two minutes

Everything below is on chain and links to the explorers. Transactions are joined by event data (origin tx hash + price id + borrower, all indexed), never by time. The Chainlink-triggered loops ran on the current deployment (2 Dec 2026); every other run below took place on the 29 Nov 2026 deployment, archived in `contracts/deployments/testnet-2026-11-29/` and still on chain.

**A Chainlink round, no transaction from us** (aggregator round 299735, 2 Dec 2026, on the current deployment). The origin is a `transmit` sent by a Chainlink transmitter (`0xC1d6…2c6`) to the ETH/USD aggregator `0xa24A…e7a3`; it emits `AnswerUpdated(167853000000, 299735, …)`. ReactiveRepay sees it through its third subscription and requests callbacks carrying the proxy round id 18446744073709851351 = (1 << 64) + 299735, which the vault and AaveProtector read back from the proxy's `latestRoundData()` before moving funds. Two loans were armed beforehand by `bench/chainlink.mjs`, each with a $1,844.71 trigger above the $1,677.01 Chainlink answer: a vault loan (1 mCOL / 1,157 mUSD, borrower `0x70Ff…8C66`) and the Aave V3 loan (health factor 1.30, borrower `0x6bf3…e9Dc`).

| Step | Chain | What the chain shows | Tx |
|---|---|---|---|
| `AnswerUpdated` round 299735, $1,678.53 | Base Sepolia | sent by the Chainlink transmitter, not by us; block 66,490,396 | [0x976efe96…](https://sepolia.basescan.org/tx/0x976efe96997c8e56d32bed2d5abf81bd322d6355975bcc9ed8301052b9880696) |
| `RepayRequested` (origin tx, round id, vault borrower) | Reactive Lasna | main ReactiveRepay `0x1E6C…a2a4` | [0x9149ff1d…](https://lasna.reactscan.net/tx/0x9149ff1de61e27ea68d4101f2903f48bb2ec13dae23e12efabee7d32c00a0b27) |
| `RepayRequested` (same origin tx and round id, Aave borrower) | Reactive Lasna | Aave route ReactiveRepay `0x54B4…DdE4`, same Lasna block | [0x6e2b8d7b…](https://lasna.reactscan.net/tx/0x6e2b8d7bce482c9732019182903dd78419bc5435268b3ed6c0fdbbed61b96439) |
| `AutoRepaid` (same origin tx and round id) | Base Sepolia | **37.98 mUSD** from the reserve: debt 1,157.00 → 1,119.02, ratio 145.07% → **150.00%**; **7 blocks / 1 s** after the round | [0x2b0143d5…](https://sepolia.basescan.org/tx/0x2b0143d59706a441340063c3e111c9ef886dc1b1600e8ae52076f118a2bc30ef) |
| `AaveAutoRepaid` + Aave's own `Repay` | Base Sepolia | **0.436094 USDC** repaid on the Aave pool for the borrower: variable debt 3.290105 → 2.854012, health factor 1.3012 → **1.5000**; **9 blocks / 1 s** after the round | [0x002e70a4…](https://sepolia.basescan.org/tx/0x002e70a48f8fdd89af25fef635b3fa49ac398a821aa89923824df4327a3d6eaf) |

The next two rounds, 299736 ($1,675.78) and 299737 ($1,673.08), each nudged both loans just under their target and each was repaid back to it: vault 1.83 and 1.80 mUSD, Aave 0.004677 and 0.004591 USDC. Over the three rounds, the six callbacks landed 5–9 blocks after the round, 1 s by block timestamps every time. Every callback was sent by Reactive's callback operator `0xF9F6…14B0` through the callback proxy, and every Lasna transaction by Reactive's executor to the system contract. All hashes are in [bench/results/2026-12-02-chainlink/summary.md](bench/results/2026-12-02-chainlink/summary.md) and [rounds.json](bench/results/2026-12-02-chainlink/rounds.json). If Basescan shows a bot check, the same transactions are on Blockscout: [round](https://base-sepolia.blockscout.com/tx/0x976efe96997c8e56d32bed2d5abf81bd322d6355975bcc9ed8301052b9880696), [vault callback](https://base-sepolia.blockscout.com/tx/0x2b0143d59706a441340063c3e111c9ef886dc1b1600e8ae52076f118a2bc30ef), [Aave callback](https://base-sepolia.blockscout.com/tx/0x002e70a48f8fdd89af25fef635b3fa49ac398a821aa89923824df4327a3d6eaf). Setup and teardown were our own transactions: opening the vault loan needed a fresh PriceOracle price, so the owner set $1,928.56, above the trigger, which requested nothing. After the rounds, both rules were switched off and the oracle was synced back to Chainlink.

**One full loop: a loan rescued from 115%** (oracle v5, 29 Nov 2026). 1 mCOL against 1,000 mUSD; the price fell from $1,652.33 to $1,150.

| Step | Chain | What the chain shows | Tx |
|---|---|---|---|
| `PriceUpdated` v5, $1,150 | Base Sepolia | ratio 165.23% → **115%**, under the 120% liquidation line | [0xc2eab594…](https://sepolia.basescan.org/tx/0xc2eab594f233d6adb3213df4d096937b2557786eb0f65c7ad2d93cb2250a5cb8) |
| `RepayRequested` (origin tx, v5, borrower) | Reactive Lasna | ReactiveRepay decided this loan needs a repay | [0x984d7e81…](https://lasna.reactscan.net/tx/0x984d7e8164de3f3b22e05a6fd9fc19799d30b80106358a20b3029fa657e14911) |
| `AutoRepaid` (same origin tx, v5, borrower) | Base Sepolia | **233.33 mUSD** from the reserve: debt 1,000 → 766.67, reserve 300 → 66.67, ratio back to **150%**; **4 blocks** after the price | [0x023d869b…](https://sepolia.basescan.org/tx/0x023d869b822912b9662077e90a1397546524e0933558c26ac1e22142a43f69bf) |
| Same crash, unprotected twin loan | Base Sepolia | liquidated: 0.913 mCOL taken for 1,000 mUSD of debt | [0xcf8d4019…](https://sepolia.basescan.org/tx/0xcf8d4019974d5e5c021b4a69ddcca8e69dbe10a06f5affdddeb22acf66fc783f) |

If Basescan shows a bot check, the same Base Sepolia transactions are on Blockscout: [price](https://base-sepolia.blockscout.com/tx/0xc2eab594f233d6adb3213df4d096937b2557786eb0f65c7ad2d93cb2250a5cb8), [callback](https://base-sepolia.blockscout.com/tx/0x023d869b822912b9662077e90a1397546524e0933558c26ac1e22142a43f69bf), [liquidation](https://base-sepolia.blockscout.com/tx/0xcf8d4019974d5e5c021b4a69ddcca8e69dbe10a06f5affdddeb22acf66fc783f). The callback is sent by Reactive's callback operator (`0xF9F6…14B0`) to the callback proxy, and the Lasna transaction by Reactive's executor (`0x038E…6B82`) to the system contract: neither is one of our wallets.

**One safe skip** (benchmark run 3, oracle v25). The price was pushed again at $980 while the loan was already exactly at 150%: Reactive still called back, and the vault checked the loan and moved nothing.

| Step | Chain | What the chain shows | Tx |
|---|---|---|---|
| `PriceUpdated` v25, $980 | Base Sepolia | loan at 150.00% (debt 653.33, reserve 153.33) | [0x2d0e5fcd…](https://sepolia.basescan.org/tx/0x2d0e5fcd6672cd80a2e3da3817fe5208c9cda9fdc96bb6acf9c647dd4ca12efa) |
| `RepayRequested` | Reactive Lasna | price at or under the $1,350 trigger | [0xd392e4fb…](https://lasna.reactscan.net/tx/0xd392e4fb020b5e1d848f2ff08a57a1e308fa00bd9a368853f86dc0d54b8e23fe) |
| `CallbackSkipped(reason = NothingToRepay)` | Base Sepolia | debt 653.33 → 653.33, reserve 153.33 → 153.33; 6 blocks after the price | [0xcde75225…](https://sepolia.basescan.org/tx/0xcde7522500fe9e6568dacc6e04fdbc8db051c3c4fa37c3227252cbdcbe477da1) ([Blockscout](https://base-sepolia.blockscout.com/tx/0xcde7522500fe9e6568dacc6e04fdbc8db051c3c4fa37c3227252cbdcbe477da1)) |

"Unchanged" is checked on chain: the vault's previous event for this loan (`AutoRepaid` v24) left debt 653.33 and reserve 153.33, the next one (`AutoRepaid` v26) starts from the same numbers, and the skip is the only event for this loan in between.

**What is proven where.** On chain: repays triggered by real Chainlink rounds, on the vault and on Aave V3 (three rounds, six callbacks, above); the `NothingToRepay` skip above, a price above the trigger with no request (benchmark run 6), liquidations, and a late call that found the loan already liquidated (`CallbackSkipped(NoPosition)` in the keeper vault, [comparison](bench/results/2026-12-02-compare/summary.md)). Local tests only: the Chainlink-path skips and filters (`StaleFeed`, `NotLatestRound`, `InvalidFeedAnswer`, `ConfiguredAfterRound`, foreign or malformed logs, duplicate rounds, a Chainlink round and a stress push at the same price repaying once, a batch of nine split 8 + 1; `contracts/test/XlmflowFeed.t.sol`), and (`contracts/test/Xlmflow.t.sol`) a Reactive callback overtaken by a newer price (`NotLatestVersion`), the same callback delivered again (`AlreadyPaid`), an empty reserve (`ReserveEmpty`), and a manual repay, reserve withdrawal or closure while the callback is in flight.

**Benchmark, 2 Dec 2026** ([summary](bench/results/2026-12-02-loops/summary.md), [runs.csv](bench/results/2026-12-02-loops/runs.csv), [runs.json](bench/results/2026-12-02-loops/runs.json)): 20 price updates on the protected demo loan.

| Attempts | Repaid | Safe skips (`NothingToRepay`) | No request, by design (price above trigger) | Failed | Timed out |
|---|---|---|---|---|---|
| 20 | 16 | 3 | 1 | 0 | 0 |

| Latency over the 19 full loops (price → Lasna → callback) | p50 | p95 | min | max |
|---|---|---|---|---|
| Base Sepolia blocks | 6 | 7.1* | 3 | 8 |
| Seconds, block timestamps (1 s resolution) | 1 | 2 | 0 | 2 |
| Blocks × measured 0.201 s/block | 1.2 s | 1.4 s | | |

\* Quantiles by linear interpolation over the 19 samples. With 19 samples the nearest-rank p95 is the maximum: 8 blocks / 2 s.

Every row has the three tx hashes and explorer links, blocks and timestamps, price, debt, ratio and reserve before and after, and the planned versus actual repay.

**Reactive Network vs a polling keeper** ([summary](bench/results/2026-12-02-compare/summary.md), [repeat](bench/results/2026-12-02-compare-repeat/summary.md)). Two identical loans; the keeper arm runs the same `autoRepay` code in a second vault (`contracts/script/DeployKeeperFixture.s.sol`). Drop 1: $1,650 → $1,350 (trigger). Drop 2, 10–12 s later: $1,150, where a loan not yet repaid sits at 115%. A liquidator tries both loans right after drop 2.

| Keeper polls every | Reactive: repay after drop 1 | Keeper: repay after drop 1 | Reactive loan at drop 2 | Keeper loan at drop 2 |
|---|---|---|---|---|
| 30 s (first poll 15 s after drop 1) | 9 blocks / 2 s | none before drop 2 | 127.77%, not liquidatable | 115%, **liquidated** ([tx](https://sepolia.basescan.org/tx/0x02fbef63343a214312252e342fc98be6fb8bd804e3e76829fa62e4fcb975c159)) |
| 30 s, repeated | 8 blocks / 2 s | none before drop 2 | 127.77%, not liquidatable | 115%, **liquidated** ([tx](https://sepolia.basescan.org/tx/0x87566207209d8f40d3f46897d3f993f7ab22c0814aff78ec89f88a6240ff5846)) |
| 12 s (first poll 6 s after drop 1) | 3 blocks / 1 s | 33 blocks / 7 s | 127.77%, not liquidatable | 127.77%, not liquidatable |
| 2 s (first poll 1 s after drop 1) | 7 blocks / 2 s | 23 blocks / 5 s | 127.77%, not liquidatable | 127.77%, not liquidatable |

A keeper that polls faster than the gap between drops also saves the loan here; one that polls slower lets it be liquidated. Reactive reacted to each log in 1–2 s with no polling interval to tune.

**Run it again.** `chainlink.mjs` waits for real Chainlink rounds; `loops.mjs` and `compare.mjs` push prices with `setPrice`, so the operator must be the oracle owner: on this deployment that is the demo wallet; anyone can redeploy with `contracts/deploy.sh` and be the owner of their own copy. Signers come from the environment (a Foundry keystore with a password file, or `*_PRIVATE_KEY`); nothing in the repo holds a key.

```bash
cd contracts && forge test                     # 70 tests: 46 core, 8 Aave adapter, 16 Chainlink path
DEPLOY_TAG=testnet forge script script/DeployKeeperFixture.s.sol --rpc-url https://sepolia.base.org --broadcast --account <owner>   # once, for the comparison
cd ../bench && npm install
OPERATOR_ACCOUNT=<keystore> OPERATOR_PASSWORD_FILE=<file> node loops.mjs                     # 20 runs → bench/results/<date>-loops/
OPERATOR_ACCOUNT=<keystore> OPERATOR_PASSWORD_FILE=<file> BORROWER_ACCOUNT=<keystore> BORROWER_PASSWORD_FILE=<file> node compare.mjs   # → bench/results/<date>-compare/
node multi.mjs                                 # 3 runs, ten derived fixture wallets → bench/results/<date>-multi/ (node multi.mjs --cleanup closes them)
COMPARE_REPS='[{"period":2,"phase":0.25,"gap":6}, …]' RUN_SUFFIX=-grid node compare.mjs
STEP=1..4 DEPLOY_TAG=testnet forge script ../contracts/script/DeployAave.s.sol …  &&  node aave.mjs   # Aave V3 fixture and demo
ROUNDS=3 node chainlink.mjs                    # arms a vault loan and an Aave loan, waits for real Chainlink rounds → bench/results/<date>-chainlink/
```

## Buildathon submission

| Requirement | Where |
|---|---|
| Track | **Every Second Counts**: price-triggered loan protection that has to land before liquidation |
| Networks | Reactive **Lasna** testnet in the middle, **Base Sepolia** as origin and destination |
| Public, open-source repo | This repository, [MIT license](LICENSE) |
| Demo video (under 3 min) | [media/xlmflow-demo.mp4](https://github.com/longbds0108/Omni-Buildathon/raw/main/media/xlmflow-demo.mp4) (2:35) |
| Deployed contract addresses | [Testnet deployment (live)](#testnet-deployment-live) |
| Transaction hashes for the full loop | A loop triggered by a real Chainlink round, vault and Aave ([Verify it in two minutes](#verify-it-in-two-minutes), [summary](bench/results/2026-12-02-chainlink/summary.md)), the [benchmark data](bench/results/2026-12-02-loops/summary.md) (20 runs, every hash linked) and [Testnet proof](#testnet-proof) |
| Latency across the full loop | **p50 6 blocks / 1 s, p95 7.1 blocks / 2 s over 19 full loops, 0 timeouts** (2 Dec benchmark, 0.201 s per Base Sepolia block); earlier 18 loops on 29 Nov: median 6.5 blocks. [Latency](#latency) |
| Timers on Base Sepolia | Price freshness (15 min), faucet cooldown (1 h) and feed age (24 h) all use `block.timestamp`, never block counts |
| Built during the event | First commit on 17 Nov 2026 |

**What Reactive does here, with no off-chain bot:** `ReactiveRepay` holds three subscriptions. It mirrors every borrower's protection rule from the vault's `RouteUpdated` event (up to 32 loans, each with its own trigger, changed at any time without a redeploy). On every **Chainlink ETH/USD round** (`AnswerUpdated` on the aggregator, published by the Chainlink network with no transaction from us) and on every stress price from the PriceOracle, it decides which loans need a repay and batches them into callbacks of up to 8 borrowers. The vault then re-checks the same source (for a round: still the latest on the proxy, positive, under an hour old) and the borrower's rule before it moves any funds, and records a reason when it skips.

## Try it with your own wallet

1. Open the dashboard and connect a wallet on Base Sepolia (a little Base Sepolia ETH for gas).
2. **Position → Get test tokens**: 2 mCOL and 2,000 mUSD from the token faucets (once per hour per wallet).
3. Approve mCOL and open 1 mCOL against 1,000 mUSD. If the price is stale: **Push price → Use market price** (Chainlink ETH/USD).
4. **Protection**: set your own trigger and limit, turn protection on, fund the reserve. The *Triggers* card shows **In sync** once ReactiveRepay on Lasna has mirrored your rule, usually within seconds.
5. Either wait: with a trigger above the current Chainlink ETH/USD price, the next Chainlink round (every 2–3 minutes in the middle of the testnet distribution) repays the loan with no transaction from you. Or **Push price** at or under your trigger (any wallet may move the price by at most 40% per update); the repay lands within a couple of seconds. Follow oracle-version runs in Activity and Execution Details; Chainlink-round callbacks show in the event log as "Chainlink round N".
6. Loans without protection that fall under 120% get a **Liquidate** button on the Activity page.

## Repository

| Path | What |
|---|---|
| `contracts/` | Foundry project: contracts, tests, deploy scripts, manifest builder |
| `frontend/` | Vite homepage (`/`), docs (`/docs/`) and React + TypeScript + viem + wagmi/RainbowKit dashboard (`/app/`) |
| `bench/` | Testnet benchmarks: `chainlink.mjs` (loops triggered by real Chainlink rounds), `loops.mjs` (full-loop latency), `multi.mjs` (one update, many loans, two callbacks), `compare.mjs` (Reactive vs polling keeper), `aave.mjs` (Aave V3 position); results in `bench/results/` |
| `docs/chainlink-source.md` | The Chainlink ETH/USD aggregator on Base Sepolia: event layout, topic0, round ids, measured cadence |
| `contracts/src/integrations/AaveProtector.sol` | Aave V3 adapter: same route and callback contracts, repays Aave debt on the borrower's behalf |
| `media/xlmflow-demo.mp4` | The demo video |
| `docs/demo-video.md` | Shot list of the recorded demo video |
| `docs/video-script.md` | Script for a second video: Reactive vs polling keeper |
| `docs/dorahacks-update.md` | Update text for the DoraHacks build page |
| `docs/dorahacks-multi.md` | Draft: multi-position execution, keeper grid and Aave evidence |
| `XLMFLOW_MVP.md` | The original build brief |

## Contracts

| Contract | Chain | Role |
|---|---|---|
| `TestToken` (mCOL, 18 decimals; mUSD, 6 decimals) | Base Sepolia | Test tokens; anyone may `claim()` (2 mCOL / 2,000 mUSD, once per hour) |
| Chainlink ETH/USD | Base Sepolia | Not ours. Proxy `0x4aDC…7cb1` (8 decimals, phase 1), aggregator `0xa24A…e7a3` emits `AnswerUpdated(int256 indexed current, uint256 indexed roundId, uint256 updatedAt)` on every round |
| `PriceOracle` | Base Sepolia | `pushPrice()` is a public stress test, at most ±40% per update; `syncFromFeed()` copies Chainlink ETH/USD (anyone); `setPrice()` is an owner reset. `version` +1 per update; emits `PriceUpdated(uint256 indexed version, uint256 priceE6, uint256 updatedAt)`. `feed()` is the Chainlink proxy |
| `LendingVault` | Base Sepolia | Zero-interest loans for any wallet, per-borrower reserve and protection rule, **real liquidation under 120%**, `autoRepay` (oracle version) and `autoRepayFromFeed` (Chainlink round, re-read from the proxy) for the registered receiver, `RouteUpdated` on every rule change |
| `ReactiveRepay` | Reactive Lasna | Mirrors every borrower's trigger from `RouteUpdated`; on each Chainlink round and each oracle version, requests repays for every loan whose trigger is hit, 8 per callback |
| `RepayReceiver` | Base Sepolia | `executeRepayFromFeed(address reactiveSender, address[] borrowers, uint256 roundId, bytes32 originTxHash)` and `executeRepay(…, uint256 oracleVersion, …)`, both behind `onlyServiceProvider` + `onlyCallbackSender`; one borrower can never block the others (`try`/`catch`) |

### Vault rules

- Open at **160%** or more, with an oracle price no older than **15 minutes** (`PRICE_FRESHNESS`).
- `collateralValueE6 = collateralE18 × priceE6 / 1e18`, `ratioBps = value × 10,000 / debt`, all rounded down (`Math.mulDiv`).
- Auto-repay: `targetDebt = floor(value × 10,000 / 15,000)`, `amount = min(debt − targetDebt, reserve, maxRepayAmount)`. Restores **150%** unless the reserve or the limit caps it.
- **Liquidation:** under **120%** at a fresh price, anyone may `liquidate(borrower)`: they repay the whole debt and take collateral worth the debt plus **5%**, capped at all of it. The rest of the collateral and the whole reserve go back to the borrower.
- `autoRepay` checks, in order: position open, protection on, price fresh, price at or under the borrower's trigger, callback carries the latest oracle version, not yet paid for this borrower and version, version newer than the last open or configuration, something to repay. A valid but inapplicable callback is **skipped** with a `CallbackSkipped(reason)` event, not reverted. Unauthorised callers revert.
- Lendable liquidity and reserves are booked apart: vault mUSD balance = `liquidity + totalReserves`.
- `configVersion` only rises, so a callback requested before a reconfiguration, a reopen or a liquidation never touches the new rule or loan.
- `autoRepayFromFeed` (a Chainlink round) checks, in order: position open, protection on, the proxy's `latestRoundData()` (answer above zero → else `InvalidFeedAnswer`; `updatedAt` within **1 hour** of `block.timestamp` → else `StaleFeed`; round id equal to the callback's → else `NotLatestRound`), price at or under the trigger, not yet paid for this borrower and round, round `updatedAt` after the borrower's last open or configuration (`ConfiguredAfterRound`), something to repay, reserve not empty. Round ids are ≥ 2^64 and oracle versions are small, so one `paid` map covers both without collisions: a Chainlink round and a stress price at the same level each repay at most once, and the second finds the loan already at 150% (`NothingToRepay`).

### Reactive Network specifics (Omni)

| Item | Value |
|---|---|
| Lasna RPC | `https://lasna-rpc.rnk.dev/` (chain 5318007, lREACT) |
| System contract (Lasna) | `0x8888888888888888888888888888888888888888` |
| Base Sepolia callback proxy | `0x476F44b11F5C942c58f4c8E3d0300E5710743585` |
| Chainlink ETH/USD (Base Sepolia) | `0x4aDC67696bA383F43DD60A9e78F2C97Fbbfc7cb1` |
| Explorers | `https://sepolia.basescan.org`, `https://lasna.reactscan.net` |
| Faucet (Base Sepolia → lREACT) | `request(address)` on `0x2afaFD298b23b62760711756088F75B7409f5967`, 1 ETH → 100 lREACT |

- Library: **reactive-lib-omni v0.1.0**, commit `3ade0dcf1d27e67e5783ef807e73a1b9e0c0cce8`. Other pins: OpenZeppelin Contracts v5.1.0, forge-std v1.9.4, Solidity 0.8.29.
- Three subscriptions through the system contract, all on Base Sepolia: `RouteUpdated(address,uint256,bool)` from the vault, `PriceUpdated(uint256,uint256,uint256)` from the oracle, and `AnswerUpdated(int256,uint256,uint256)` (topic0 `0x0559884f…6fc5f`) from the Chainlink ETH/USD aggregator, whose address and phase id the deploy script reads from the proxy. `react()` is `onlySystem`; logs that don't match are ignored rather than reverted, because a reverted `react()` is still charged. Each source has its own shape check: vault and oracle logs need `opCode` 2 and 64 bytes of data; Chainlink logs need `opCode` 3, 32 bytes of data, an answer above zero and an aggregator round under 2^64.
- One decision per oracle version (`handled[version]`) and per Chainlink proxy round (`handledRound[(phaseId << 64) | round]`); the callback's function says which source it is (`executeRepayFromFeed` or `executeRepay`). At most 32 mirrored loans (`RouteRejected` beyond that); callbacks carry up to 8 borrowers with a 1,000,000 gas limit (a full batch of 8 repays uses well under that in `test_BatchesSplitAtEightAndFitGasLimit` and `test_FeedBatchesSplitAtEightAndFitGasLimit`).
- The payload's first argument is `address(0)`; the callback proxy overwrites it with ReactiveRepay's address.
- Funding: `depositTo(address)` on the system contract for ReactiveRepay (lREACT) and on the callback proxy for RepayReceiver (Base Sepolia ETH). Both contracts expose `coverDebt()`.

## Run it

### Tests

```bash
cd contracts
forge test            # 70 tests (46 core, 8 Aave adapter, 16 Chainlink path), including a 256-run fuzz of the repay bounds
```

Covers: price above, at and below the trigger; wrong chain, emitter, topic and log shape, forged route logs; unauthorised `react`; wrong proxy and wrong injected sender; duplicate request and duplicate callback; out-of-order and stale callbacks; protection off; **each borrower's own trigger, changed without a redeploy**; a lagging route overridden by the vault's own rule; the 32-loan cap; batches split at 8 and within the gas limit; reconfiguration and reopen; zero debt, limit below the gap, empty reserve; reserve isolation; decimal precision; liquidity books; **liquidation rules, bonus math and a stale-price guard**; **the same crash on a protected and an unprotected loan**; Chainlink sync (decimals, stale, invalid answer); the ±40% stress bound; the faucet cooldown. **Late and repeated callbacks:** a manual partial repay while the callback is in flight (the vault repays only the gap left), a manual repay back to safety (skipped), liquidation, reserve withdrawal or loan closure before the callback lands (skipped, nothing moves), a short reserve shared by two requests (spent once, never overdrawn), two close requests delivered newest first (debited once), the same callback delivered three times and the same borrower twice in one batch (repaid once). Each checks debt, reserve, position state and the vault's books, not only events. `test_AcceptanceScenario` replays the brief: $1,800 → 180%; $1,400 → 140%, no request; $1,350 → request, repay 100 mUSD, debt 900, reserve 50, back to 150%. **Chainlink path** (`contracts/test/XlmflowFeed.t.sol`, with `MockChainlinkAggregator` emitting the real `AnswerUpdated` layout): three subscriptions; a round repays with no transaction from the borrower or the operator; a foreign emitter, wrong topic, wrong `opCode`, wrong data length, another chain or an aggregator round of 2^64 or more is ignored; an answer of zero or less is ignored; a duplicate round requests nothing; a round above the trigger requests nothing; a stale feed (`StaleFeed`), a superseded round (`NotLatestRound`, then the newer round repays), an invalid answer, a rule changed after the round and a vault with no feed are skipped; a Chainlink round and a stress push at the same price, in either order, repay once; nine borrowers on one round split 8 + 1 and fit the gas limit; only the receiver may call the feed path; and `AaveProtector` repays a mock Aave pool's variable debt on a round.

### Dashboard

```bash
cd frontend
npm install
npm run dev           # http://127.0.0.1:5173/ (homepage), /docs/ (guide), /app/ (dashboard)
```

The dashboard shows **real testnet data only**, from `frontend/public/manifest.json` (written by `contracts/deploy.sh`). Reads need no wallet. With a wallet connected, the pages show that wallet's own loan; the sidebar switches between it and the two demo loans. Overview compares the protected and the unprotected demo loan; Activity lists every open loan (with **Liquidate** under 120%) and the latency of every loop; Execution Details shows one run's three transactions, its callback batch, the ten checks and its latency.

Developers only: `VITE_DEV_SIMULATION=1` enables a labeled in-browser or local-anvil simulation. Optional: `VITE_WALLETCONNECT_PROJECT_ID` for WalletConnect and mobile wallets.

### Local simulation on two chains

```bash
cd contracts && ./local.sh          # anvil 31337 (Base stand-in) + 31338 (Lasna stand-in), deploy, wire, demo position
cd ../frontend && npm run relayer   # plays Reactive Network: forwards PriceUpdated and RouteUpdated, delivers callbacks
VITE_DEV_SIMULATION=1 npm run dev
```

### Testnet deployment

You need Base Sepolia ETH and lREACT on Lasna (send Base Sepolia ETH to the faucet above).

```bash
cd contracts
cp .env.example .env && $EDITOR .env && source .env     # ACCOUNT (Foundry keystore) or PRIVATE_KEY; never commit .env
./deploy.sh
```

`deploy.sh` checks the chain IDs and that the callback proxy, the system contract and the Chainlink feed have bytecode, then:

1. **Base Sepolia:** faucet tokens, `PriceOracle` on Chainlink ETH/USD, `LendingVault` with 100,000 mUSD of liquidity, two funded demo wallets, first price synced from Chainlink.
2. **Lasna:** deploy `ReactiveRepay` for the vault, the oracle and the Chainlink aggregator (read from the proxy's `aggregator()` and `phaseId()`; the script requires 8 decimals).
3. **Base Sepolia:** deploy `RepayReceiver`, register it on the vault, fund its callback gas.
4. **Lasna:** set the recipient, fund reactive gas, register the three subscriptions.

It writes `contracts/deployments/testnet/manifest.json` (every address and deploy or funding tx) and publishes it to the dashboard. Then open the two demo loans:

```bash
forge script script/DemoPosition.s.sol --rpc-url $BASE_SEPOLIA_RPC --broadcast --account <protected>                 # 1 mCOL / 1,000 mUSD, reserve 300, trigger $1,350
PROTECT=false forge script script/DemoPosition.s.sol --rpc-url $BASE_SEPOLIA_RPC --broadcast --account <unprotected>  # same loan, no protection
SYNC=1 forge script script/PushPrice.s.sol --rpc-url $BASE_SEPOLIA_RPC --broadcast --account <any>                   # copy Chainlink ETH/USD
```

## Latency

End-to-end latency is the callback block's timestamp minus the price update block's timestamp, both on Base Sepolia, so both come from one clock. Timestamps count whole seconds, so the block distance is reported too: Base Sepolia makes a block about every 0.2 s. The dashboard computes both for every loop that ever landed (Activity and Execution Details, *Latency over every loop*).

Measured on the live deployment on 29 Nov 2026: **18 loops, 18 repaid, 0 failed.**

| | Seconds (timestamps) | Blocks | ≈ time at 0.2 s/block |
|---|---|---|---|
| Median | 1 s | 6.5 | 1.3 s |
| Mean | | 6.50 | 1.3 s |
| Best | 1 s | 4 | 0.8 s |
| Worst | 2 s | 9 | 1.8 s |

The 2 Dec benchmark (20 runs, p50 6 blocks / 1 s, p95 7.1 blocks / 2 s) is in [Verify it in two minutes](#verify-it-in-two-minutes) and `bench/results/`. The 29 Nov runs below: the first test (v3), the crash demo (v5), twelve spaced updates stepping the price down by $10 (v6–v17), a burst of three updates sent back to back with consecutive nonces (v18–v20), each one handled in order, and a self-serve run from a second wallet with its own $1,500 trigger (v22), which repaid that loan while the $1,350 demo loan was correctly left alone. Full table in [Testnet proof](#testnet-proof).

## Testnet deployment (live)

Deployed on 2 Dec 2026 with `contracts/deploy.sh`. The full manifest, with every deploy and funding transaction, is `contracts/deployments/testnet/manifest.json`; the Aave fixture is `contracts/deployments/testnet/aave.json`.

| Contract | Chain | Address |
|---|---|---|
| PriceOracle | Base Sepolia | [`0x47996ddc08aE7438F5c29a99f7f184FB7FEb30c8`](https://sepolia.basescan.org/address/0x47996ddc08aE7438F5c29a99f7f184FB7FEb30c8) |
| LendingVault | Base Sepolia | [`0x45e4CeaF5CC516d8323C87fBbE240603C1f91aEf`](https://sepolia.basescan.org/address/0x45e4CeaF5CC516d8323C87fBbE240603C1f91aEf) |
| RepayReceiver | Base Sepolia | [`0xd2AB347fF5D44340A589bedC32e097790c940402`](https://sepolia.basescan.org/address/0xd2AB347fF5D44340A589bedC32e097790c940402) |
| mCOL | Base Sepolia | [`0xB7CB525fFeefF013178C98Da4109eE845D737e55`](https://sepolia.basescan.org/address/0xB7CB525fFeefF013178C98Da4109eE845D737e55) |
| mUSD | Base Sepolia | [`0xE77EfC6C2A82915e566F457fe1EE624f97821f2A`](https://sepolia.basescan.org/address/0xE77EfC6C2A82915e566F457fe1EE624f97821f2A) |
| ReactiveRepay (three subscriptions) | Reactive Lasna | [`0x1E6C541c6d12636D705FF06BaA0e9b0889bEa2a4`](https://lasna.reactscan.net/address/0x1E6C541c6d12636D705FF06BaA0e9b0889bEa2a4) |
| Chainlink ETH/USD proxy (not ours) | Base Sepolia | [`0x4aDC67696bA383F43DD60A9e78F2C97Fbbfc7cb1`](https://sepolia.basescan.org/address/0x4aDC67696bA383F43DD60A9e78F2C97Fbbfc7cb1) |
| Chainlink ETH/USD aggregator (not ours; emits `AnswerUpdated`) | Base Sepolia | [`0xa24A68DD788e1D7eb4CA517765CFb2b7e217e7a3`](https://sepolia.basescan.org/address/0xa24A68DD788e1D7eb4CA517765CFb2b7e217e7a3) |
| Demo loan, protected (also oracle owner) | Base Sepolia | `0xF9642B695D4DDf58599c953a791F94c2e96b6a57` |
| Demo loan, unprotected | Base Sepolia | `0x7a7029FfC5C29Dd41FEa7b03d8BBfaCB844caF2D` |
| AaveProtector (Aave V3 adapter, fixture) | Base Sepolia | [`0xdf90F065B5470B6e8A216C1E9A12e24507Fba3f1`](https://sepolia.basescan.org/address/0xdf90F065B5470B6e8A216C1E9A12e24507Fba3f1) |
| ReactiveRepay for the Aave route (same code, three subscriptions) | Reactive Lasna | [`0x54B47e68e7F83ceD725bCef05245E9152601DdE4`](https://lasna.reactscan.net/address/0x54B47e68e7F83ceD725bCef05245E9152601DdE4) |
| RepayReceiver for the Aave route (same code) | Base Sepolia | [`0x9163bb6F5303e3d4F71b00aDEa2ec428E35ef367`](https://sepolia.basescan.org/address/0x9163bb6F5303e3d4F71b00aDEa2ec428E35ef367) |

**29 Nov 2026 deployment** (oracle versions only, no Chainlink subscription), archived in `contracts/deployments/testnet-2026-11-29/` and still on chain. Every run in this README except the Chainlink-triggered loops took place there, including the other benchmarks dated 2 Dec: PriceOracle [`0xE76e…0EdC`](https://sepolia.basescan.org/address/0xE76e8B71035f299e7095EcA07F9Be31DDd260EdC), LendingVault [`0xd5AB…Cd28`](https://sepolia.basescan.org/address/0xd5ABd5780E7340ECACCbEE0D34bE9c8a9e2aCd28), RepayReceiver [`0x0cC5…11c1`](https://sepolia.basescan.org/address/0x0cC583c6C2A5Fb0927F8434bC3b3Bd1c0dFe11c1), ReactiveRepay [`0xc05A…A7F6`](https://lasna.reactscan.net/address/0xc05A1f041a42FFa96FC24a3aeBc576b1157aA7F6), keeper comparison vault [`0x7e8a…8375`](https://sepolia.basescan.org/address/0x7e8af6Dd43893B66A431eA965b4EEA6Bf6DA8375), AaveProtector [`0xdB55…A501`](https://sepolia.basescan.org/address/0xdB553cb591eDF3cB2b8646B70d87609E4bFbA501) with its ReactiveRepay [`0x1F8A…7120`](https://lasna.reactscan.net/address/0x1F8A235387763A67E4f293E1bDFC65E149437120) and RepayReceiver [`0xE62D…4a34`](https://sepolia.basescan.org/address/0xE62D2B4Aba165fc05AE32A4c89e18B7A7b3B4a34). Earlier deployments (17 and 18 Nov 2026, single-borrower design) are archived in `contracts/deployments/testnet-2026-11-17/` and `contracts/deployments/testnet-2026-11-18/`.

## Testnet proof

On the 29 Nov 2026 deployment (archived in `contracts/deployments/testnet-2026-11-29/`).

### The crash demo (oracle v5): same crash, two loans

Both demo loans: 1 mCOL against 1,000 mUSD at the Chainlink price of $1,652.33 (165.23%). Only one has protection (trigger $1,350, reserve 300, limit 300).

| Step | Chain | Result | Tx |
|---|---|---|---|
| PriceUpdated v5, $1,150 (−30%) | Base Sepolia | both loans at **115%**, under the 120% line; block 65,202,605 | [`0xc2eab594…250a5cb8`](https://sepolia.basescan.org/tx/0xc2eab594f233d6adb3213df4d096937b2557786eb0f65c7ad2d93cb2250a5cb8) |
| RepayRequested v5 | Reactive Lasna | for the protected loan, carries origin tx and version 5 | [`0x984d7e81…57e14911`](https://lasna.reactscan.net/tx/0x984d7e8164de3f3b22e05a6fd9fc19799d30b80106358a20b3029fa657e14911) |
| AutoRepaid v5 (callback) | Base Sepolia | repaid **233.33 mUSD**: debt 1,000 → 766.67, ratio back to **150%**; block 65,202,609, **4 blocks** after the price | [`0x023d869b…a43f69bf`](https://sepolia.basescan.org/tx/0x023d869b822912b9662077e90a1397546524e0933558c26ac1e22142a43f69bf) |
| Liquidated (unprotected loan) | Base Sepolia | liquidator repaid 1,000 mUSD and took **0.913 mCOL**; the borrower got 0.087 mCOL back | [`0xcf8d4019…66fc783f`](https://sepolia.basescan.org/tx/0xcf8d4019974d5e5c021b4a69ddcca8e69dbe10a06f5affdddeb22acf66fc783f) |

### Every loop

| Version | Price | Run | Price block | Callback block | Blocks | Seconds | Outcome | Origin | Request (Lasna) | Callback |
|---|---|---|---|---|---|---|---|---|---|---|
| v3 | $1,350 | first test | 65,201,793 | 65,201,801 | 8 | 2 s | AutoRepaid | [`0xb13e6555…349335`](https://sepolia.basescan.org/tx/0xb13e6555375a62a8cce32625ed9adbb3f075cf5b3f65ddb3579e65465e349335) | [`0x50ceaada…92b3d5`](https://lasna.reactscan.net/tx/0x50ceaada6960abfbee57a9963f0a4fee01619da740d1cfd9d3bada27a392b3d5) | [`0x854018c4…041535`](https://sepolia.basescan.org/tx/0x854018c42daf5f2d7d740cbec95412f338f67d10e140920caeca534558041535) |
| v5 | $1,150 | crash demo | 65,202,605 | 65,202,609 | 4 | 1 s | AutoRepaid | [`0xc2eab594…0a5cb8`](https://sepolia.basescan.org/tx/0xc2eab594f233d6adb3213df4d096937b2557786eb0f65c7ad2d93cb2250a5cb8) | [`0x984d7e81…e14911`](https://lasna.reactscan.net/tx/0x984d7e8164de3f3b22e05a6fd9fc19799d30b80106358a20b3029fa657e14911) | [`0x023d869b…3f69bf`](https://sepolia.basescan.org/tx/0x023d869b822912b9662077e90a1397546524e0933558c26ac1e22142a43f69bf) |
| v6 | $1,140 | spaced | 65,204,172 | 65,204,181 | 9 | 2 s | AutoRepaid | [`0xc48c8a56…997a34`](https://sepolia.basescan.org/tx/0xc48c8a56902c99ae02d8fa96a5ae8d70a2d5ed26943901304374a1fc99997a34) | [`0xdc933a9d…7dda36`](https://lasna.reactscan.net/tx/0xdc933a9d7b2507edd084550f623841c4101f7c25ae634370a5bb5576567dda36) | [`0x945c07db…3408cb`](https://sepolia.basescan.org/tx/0x945c07db13ea44b4336a2c3e687989f0416e9ec3dc2c7852e800b45f263408cb) |
| v7 | $1,130 | spaced | 65,204,208 | 65,204,213 | 5 | 1 s | AutoRepaid | [`0xcbd6f684…dbb1b9`](https://sepolia.basescan.org/tx/0xcbd6f68461b66cbce7d5fe84edfb85a43c0c1e257cf3ec1cda375b4b9bdbb1b9) | [`0xd1cc340a…eaaec2`](https://lasna.reactscan.net/tx/0xd1cc340a9a58ffb3f0b8c593ea686069a16c4069cf10fff2565313786eeaaec2) | [`0xa46827f4…6cdbff`](https://sepolia.basescan.org/tx/0xa46827f4f6b76a33d4ab15e3ed09daa68a39d7a749ffeb2738e6a47fbd6cdbff) |
| v8 | $1,120 | spaced | 65,204,238 | 65,204,245 | 7 | 1 s | AutoRepaid | [`0x58f08add…4dfb78`](https://sepolia.basescan.org/tx/0x58f08add437bdbed4a4013c081de4e05b4419a30cd908a5ced8cd4aee54dfb78) | [`0x0423d7d5…49fd7f`](https://lasna.reactscan.net/tx/0x0423d7d5daf4b2b243e9d5429564e7631e9251dc78c92975548c1c711049fd7f) | [`0x80979651…e35002`](https://sepolia.basescan.org/tx/0x8097965161dbb9c425a00199216f9ae1dbdc1267f46ca803c495d034f9e35002) |
| v9 | $1,110 | spaced | 65,204,270 | 65,204,278 | 8 | 2 s | AutoRepaid | [`0x4c28d66d…ffd6a2`](https://sepolia.basescan.org/tx/0x4c28d66d7f373afac8af5772c8354b37ff720640fc783988f7e83a66c0ffd6a2) | [`0x709d2e5f…174509`](https://lasna.reactscan.net/tx/0x709d2e5fe78d2e9401e30b8bf3592a9167cfd57b994ac93ee8a6a8d9b5174509) | [`0x0ac27951…d1e957`](https://sepolia.basescan.org/tx/0x0ac279512693798560a0a992eb047821ab375c9da955b2bb268bc5ea1ed1e957) |
| v10 | $1,100 | spaced | 65,204,304 | 65,204,311 | 7 | 2 s | AutoRepaid | [`0x49a74de3…915516`](https://sepolia.basescan.org/tx/0x49a74de330918490350700c7bf32c9ee52e99f2bfa96f442eae716bf76915516) | [`0xe7e850ed…372ae0`](https://lasna.reactscan.net/tx/0xe7e850edff1fbfc3656ca9bd4517f0a247012237d70011a631f3fd3b29372ae0) | [`0x71984bf2…f75371`](https://sepolia.basescan.org/tx/0x71984bf2fd3bccf85ddf2eb93932e91c2f5e58d303fb96eb29d1e06f70f75371) |
| v11 | $1,090 | spaced | 65,204,342 | 65,204,350 | 8 | 1 s | AutoRepaid | [`0x449a1166…0a1866`](https://sepolia.basescan.org/tx/0x449a11663bff80dda0347d2c4c09b7fd563b7fac6d15242308980f1fad0a1866) | [`0x86b79788…d28e62`](https://lasna.reactscan.net/tx/0x86b79788645a8bf761f97cb16ae7ec3c74fde080413907fbfbd3255811d28e62) | [`0x1201c116…a9713a`](https://sepolia.basescan.org/tx/0x1201c116eb7590bdc4cadfc3ef928954f7419025647ec1c7ba1b2fd834a9713a) |
| v12 | $1,080 | spaced | 65,204,380 | 65,204,384 | 4 | 1 s | AutoRepaid | [`0xcf611685…9a6366`](https://sepolia.basescan.org/tx/0xcf611685aba387c63132000d0ec6ed5bc05597633d9bf8207d114ed6059a6366) | [`0x45b7133a…a64031`](https://lasna.reactscan.net/tx/0x45b7133a31ffa0e1a97941e841ee7292de2075d8bf37975f6a5193155da64031) | [`0xae54834e…f03289`](https://sepolia.basescan.org/tx/0xae54834ea56eabd830b1d9b424f57154539e4316ec40405403c8d354b1f03289) |
| v13 | $1,070 | spaced | 65,204,410 | 65,204,418 | 8 | 2 s | AutoRepaid | [`0x4cad8629…3767f0`](https://sepolia.basescan.org/tx/0x4cad86291206cadc1ed74f045ecb63cc10bcbc4dbf7693fa4b2ff36b623767f0) | [`0x70ada9e3…9bc491`](https://lasna.reactscan.net/tx/0x70ada9e3ea6528511598317dee928feb7212ac806054f9ef0c677be66f9bc491) | [`0xb18f06f0…36596d`](https://sepolia.basescan.org/tx/0xb18f06f042534045623c265c8fbf18d8dcb8d26b2120f7ca7c745b214936596d) |
| v14 | $1,060 | spaced | 65,204,446 | 65,204,452 | 6 | 1 s | AutoRepaid | [`0x9e1c56a0…5804cb`](https://sepolia.basescan.org/tx/0x9e1c56a0489134b1be33115a86a8274cd7346222ba5b3c2e809b6be59d5804cb) | [`0x621607d1…932c7b`](https://lasna.reactscan.net/tx/0x621607d1c23722925bbb130a2c8598b8cef131356a3a2d85cc3e826218932c7b) | [`0xc9ebfb76…2b6f29`](https://sepolia.basescan.org/tx/0xc9ebfb767d34b2bf259d712ebc1330e7c3b001463a3223ff8e8691f75d2b6f29) |
| v15 | $1,050 | spaced | 65,204,477 | 65,204,485 | 8 | 1 s | AutoRepaid | [`0x44fc45c5…5cdb95`](https://sepolia.basescan.org/tx/0x44fc45c578953e1251da51787b6e308bb4bb85f408debab90adead55e15cdb95) | [`0x678c5c87…c0218f`](https://lasna.reactscan.net/tx/0x678c5c87a40e8601da0e3f708c2aff9a5c700d6d0dda29fcc958b377d3c0218f) | [`0x49088011…3aa0bb`](https://sepolia.basescan.org/tx/0x490880113dee55baae6b19ff5deb9bf94a9e4c05ef32b3927144abf0223aa0bb) |
| v16 | $1,040 | spaced | 65,204,514 | 65,204,519 | 5 | 1 s | AutoRepaid | [`0xeeca7e77…a4086a`](https://sepolia.basescan.org/tx/0xeeca7e7704ba1161f605b3dcce132dfa2f775926ed957d717f873e37b7a4086a) | [`0x523435d5…9015d2`](https://lasna.reactscan.net/tx/0x523435d5fe262d56381a24efbc2af672753351038c85b94ecc588e3edf9015d2) | [`0x40d951df…197ff9`](https://sepolia.basescan.org/tx/0x40d951dfbd197dd75718a85fc790faf5920814c04274db0b23e2a7119a197ff9) |
| v17 | $1,030 | spaced | 65,204,546 | 65,204,552 | 6 | 1 s | AutoRepaid | [`0x6b710da4…e46b3a`](https://sepolia.basescan.org/tx/0x6b710da44622bf2cd5bf5ecbbf082c6af435c9a079481549f35d1325ece46b3a) | [`0xf9d0228a…f91fa5`](https://lasna.reactscan.net/tx/0xf9d0228a8d32c8900a1b5de438bbec6c4931bf429f6ce6395ef00c3783f91fa5) | [`0xe8455740…da25ec`](https://sepolia.basescan.org/tx/0xe84557402e07034a049267b6601d01c4aaa9c9f6b3e5287e4ba287fd18da25ec) |
| v18 | $1,020 | burst | 65,204,585 | 65,204,591 | 6 | 2 s | AutoRepaid | [`0x81f99716…3d8737`](https://sepolia.basescan.org/tx/0x81f99716b958861affbb42c582210b3c9696ce64913175f86770ee26d63d8737) | [`0x144e9270…f6a238`](https://lasna.reactscan.net/tx/0x144e9270ea949cd1dadfa4f944b089a224aad2fc836a1dcee89ab3a029f6a238) | [`0x9e693e61…171d5a`](https://sepolia.basescan.org/tx/0x9e693e619f91b03448255cd6bc719344d311a880a51f674662289876a4171d5a) |
| v19 | $1,010 | burst | 65,204,595 | 65,204,602 | 7 | 2 s | AutoRepaid | [`0xe0cc9b60…72f586`](https://sepolia.basescan.org/tx/0xe0cc9b60675c68f0ff6c8a41a3058f80547b4d3f48992e8f979cb3f83572f586) | [`0x02d5fb3f…faadea`](https://lasna.reactscan.net/tx/0x02d5fb3f81e8351853a04696b2ce5d5d5358e6c0186d9487ffa81d550dfaadea) | [`0x89b3a0c5…0d42a6`](https://sepolia.basescan.org/tx/0x89b3a0c5c9bc8e08d3531a9873186c9f89d14b773c20c6404f60f475c50d42a6) |
| v20 | $1,000 | burst | 65,204,603 | 65,204,608 | 5 | 1 s | AutoRepaid | [`0xb9daecd6…97a1bd`](https://sepolia.basescan.org/tx/0xb9daecd6481938a06ca7c80af0d1f3144ea8a4b4404ca59ce71c16a5ee97a1bd) | [`0xf421058b…46f843`](https://lasna.reactscan.net/tx/0xf421058b7b565e819824771df22825a3539c718b228c706cc48616424746f843) | [`0xbd22ffbf…943d71`](https://sepolia.basescan.org/tx/0xbd22ffbf484b2ae899ed8154e5b3af9bfbf0a02eb66127a0164b9dce46943d71) |
| v22 | $1,480 | self-serve wallet, own $1,500 trigger | 65,206,095 | 65,206,101 | 6 | 2 s | AutoRepaid | [`0x19dc5a93…172288`](https://sepolia.basescan.org/tx/0x19dc5a9341e6964fbf7eccfbaf722586f9a0fbb9a1b5ca26984f83851b172288) | [`0x76d1a313…9d4ca4`](https://lasna.reactscan.net/tx/0x76d1a313323dd8e155168ae30fd695b625c0e694b717bcb03a1970be7a9d4ca4) | [`0xdc3946d4…959d48`](https://sepolia.basescan.org/tx/0xdc3946d47890cf52d88c43d04d6ec927bb4c52ee489986f853d8ff12ca959d48) |

## Design choices

**A pre-funded reserve, not a collateral sale.** A protected loan is repaid from a reserve of the debt token the borrower deposits in advance. In `LendingVault` the repay is a bookkeeping move (`debt` and `reserve` down by the same amount, `liquidity` up); in `AaveProtector` it is one `Pool.repay` on the borrower's behalf. The amount is known before the callback lands, min(gap to 150%, reserve, cap). No swap means no slippage, no price impact and no sandwich exposure on a public callback transaction. The callback also needs no external liquidity that could be missing or manipulated at the moment of a crash, which is when selling collateral is worst, and the gas per borrower stays small enough for 8 borrowers per 1,000,000-gas callback. On testnet there is also nothing to sell into: mCOL has no market. The cost is capital that sits idle in the reserve, earning nothing in this version, and protection that stops once the reserve is spent (`ReserveEmpty`). A collateral-swap version would need:
- a liquid market for the collateral on the destination chain;
- a minimum output derived from the price the callback carries (the Chainlink round, re-read from the proxy), plus a cap on how far the pool price may sit from it, so that a manipulated pool skips rather than sells;
- the vault, or for Aave a flash loan of the debt asset, to release only as much collateral as is needed to stay at or above the target after fees and slippage. For Aave this also needs the borrower's aToken approval so the adapter can withdraw collateral on their behalf;
- per-borrower `try`/`catch` skips when a swap fails (the receiver already isolates borrowers);
- the batch size and gas limit re-measured, since a swap costs far more gas than a transfer;
- a per-event limit on the collateral sold, set by the borrower.

## Limitations

- **The Chainlink subscription costs lREACT on every round.** ReactiveRepay reacts to every Chainlink ETH/USD round, whether or not a loan is affected: about 315 rounds a day on Base Sepolia (628 in 47.9 h, [docs/chainlink-source.md](docs/chainlink-source.md)). Measured on the main route right after deployment: 0.0714 lREACT over 5 rounds that triggered no loan, about **0.0143 lREACT per round, about 4.5 lREACT a day per route** before any callback. Measured again on 2 Dec from the reserve at every Lasna block over 55 minutes: each round charged exactly 0.014276 lREACT on the main route and 0.013818 on the Aave route; 13 rounds came in that window, about 4.9 and 4.7 lREACT a day, and a 9-minute burst of rounds ran at about 6.9 a day. After a second top-up at 16:00 UTC on 2 Dec (62 lREACT from the Ethereum Sepolia faucet, [faucet tx](https://sepolia.etherscan.io/tx/0x75ab6c62d067ad7c5af38682b52a84e27ef8701794880d21642fa23f1b851c54); deposits to the main route [1](https://lasna.reactscan.net/tx/0x87a36a976c68a49988c52e5470ea4bac9f67f4a1aca346c51fcf2ba0c1aa9f37), [2](https://lasna.reactscan.net/tx/0xdb487789f7ff0a1aa046baa524ff86601134502f39c0be988c7b03b91a9ba056) and the Aave route [1](https://lasna.reactscan.net/tx/0x93989e549e592117b77dfc2674f303b9423781a3544f68ec9ecb19fd8ac24614), [2](https://lasna.reactscan.net/tx/0x58452f81b118e1e84620cf3daedf0144b72001a9796e79dee3ae3e6bb43220b6)), the main route held 51.89 lREACT and the Aave route 50.21, about 3,630 rounds each: about 10.6 days at the hour's pace (to about 13 Dec), about 7.5 days at the burst pace, less when rounds trigger callbacks. Each route has to be topped up (`depositTo` on the system contract, then `coverDebt()` if a debt was recorded), or Reactive stops running its `react()`.
- **Two price paths.** Opening a loan, `liquidate` and the stress test read the PriceOracle (a Chainlink copy via `syncFromFeed`, a stress price or an owner reset); only the Chainlink-round callbacks read the proxy directly. A stress price can make a loan liquidatable at a price Chainlink never published. That is the point of the stress test, and it is a testnet feature.
- **The market sets the timing.** The testnet feed follows the real ETH/USD price: a demo cannot choose when a round lands (33 s to 20.5 min apart in the 48 h measured) or how far it moves (median 0.17% per round). `bench/chainlink.mjs` sets a trigger above the market so that the next round fires. Crashes on demand still go through `pushPrice`.
- **A superseded round is skipped, not retried.** If a newer round is on the proxy when the callback lands, the vault skips (`NotLatestRound`); the newer round gets its own decision on Lasna. The same holds for oracle versions (`NotLatestVersion`).
- **Rule changes are ordered by block timestamp for Chainlink rounds.** A round whose `updatedAt` is at or before the borrower's last open or configuration is skipped (`ConfiguredAfterRound`). Timestamps have 1 s resolution, so a rule changed in the same second as a round treats that round as older.
- **Scale.** At most 32 mirrored loans per ReactiveRepay and 8 borrowers per callback.
- **Testnet only.** Mock tokens (mCOL is priced at ETH/USD), zero-interest loans, no audit. The Aave adapter repays variable debt in one asset (USDC) for a fixture position.

## License

MIT. See [LICENSE](LICENSE).
