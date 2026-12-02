# DoraHacks draft: Multi-position execution & keeper comparison (2 Dec 2026)

Draft only, for review before posting. Every number and link was checked against transaction receipts and contract state; data in `bench/results/2026-12-02-multi/`, `2026-12-02-compare-grid/` and `2026-12-02-aave/`.

---

**Multi-position execution & keeper comparison**

**One price update, nine loans, two callbacks.** We opened ten fixture loans in the production vault (1 mCOL / 1,100 mUSD each) and waited until ReactiveRepay on Lasna had mirrored every rule. Then a single price update moved ETH/USD from $1,900 to $1,500. Nine loans were eligible. ReactiveRepay emitted nine `RepayRequested` events in one Lasna transaction and split them into two callbacks (8 + 1 borrowers), both delivered by Reactive's callback operator through the Base Sepolia callback proxy. We ran it three times. All 3 runs succeeded, and 10 of 10 loans passed every check in each run. The callbacks landed 3–9 blocks (1–2 s) after the price update.

In each run:
- 7 loans repaid 100 mUSD and returned to 150%.
- A loan with only 40 mUSD of reserve repaid exactly 40 (141.50%).
- A loan capped at 60 per repay repaid exactly 60 (144.23%).
- A loan with a $1,400 trigger appeared in no request and no callback, and its debt and reserve did not move.

We checked every loan from receipts and state: requested and answered exactly once, repay = min(gap to 150%, reserve, cap), and debt and reserve moved by exactly the repay. The short reserve did not change any other loan's result.

Run 1:
- Price update: https://base-sepolia.blockscout.com/tx/0x28fa7af783e996dd76db7da5fddf1f041837038f5fa96a93bbb5b247e8e3e97e
- Lasna: https://lasna.reactscan.net/tx/0xe0c381da9858f684118b8f91ed3e2c5b772a4a84fce86af828b821f24462fe7a
- Callback 1 (8 loans): https://base-sepolia.blockscout.com/tx/0x4f813885265325a59b01fb0839c2bff1e0a5399ef20c9b06cc0d612ebde42bce
- Callback 2 (1 loan): https://base-sepolia.blockscout.com/tx/0xa8e2523cf0d38a732af24ce02e80d3888d7fd42c1d3461d110dfa504fb4ec27a

All three runs and every loan: https://github.com/longbds0108/Omni-Buildathon/blob/main/bench/results/2026-12-02-multi/summary.md

**Keeper comparison, 12 more repetitions.** Each repetition uses two loans with the same contract code, oracle, tokens, starting state, price path and `autoRepay` policy. One is protected by Reactive, the other by a polling keeper. The schedule was published before the first drop. It covered 2 s and 12 s polling, phases 0.25 and 0.75, and 6 s or 15 s between the drops ($1,650 → $1,350 → $1,150), with a liquidator striking right after the second drop.

- **Reactive loan:** above 120% at the second drop in **12/12** repetitions, liquidated **0** times.
- **Keeper loan:** above 120% in **8/12** and liquidated **4** times (successful `liquidate` receipts). All four came from a 6 s gap with the first poll late in the cycle, at 2 s polling as well as 12 s.
- **15 s gap:** every keeper kept up.
- **Time to first repay after the first drop** (blocks / seconds):

  | | p50 | p95 | Samples |
  |---|---|---|---|
  | Reactive | 7.5 / 1.5 s | 9 / 2 s | 12 |
  | Keeper | 23.5 / 5 s | 43.2 / 8.2 s | 8 |

  Small samples, linear interpolation.

Data and every transaction: https://github.com/longbds0108/Omni-Buildathon/blob/main/bench/results/2026-12-02-compare-grid/summary.md

**Protecting a real Aave V3 position.** On the official Aave V3 Base Sepolia market, a test wallet supplied 0.003 WETH and borrowed USDC to a health factor of 1.30. It set a $1,700 trigger and deposited a USDC reserve into `AaveProtector`, which reuses the same ReactiveRepay and RepayReceiver code. A price update to $1,650 → `RepayRequested` on Lasna → callback 8 blocks later. In that callback transaction Aave's own `Repay` event shows 0.436112 USDC repaid on the borrower's behalf, variable debt went 3.270829 → 2.834717 USDC, and the health factor rose from 1.30 to 1.50 (read back from Aave). That run's trigger was a stress price on the xlmflow oracle. On 2 Dec the same Aave loan was also repaid from a health factor of 1.30 to 1.50 on a real Chainlink ETH/USD round (aggregator round 299735), with no price transaction from us. That is the same Chainlink proxy Aave itself uses to value WETH (`AaveOracle.getSourceOfAsset(WETH)`).

- Price update: https://base-sepolia.blockscout.com/tx/0x3c11d5b63f1fbf23dcdf1517601cdfea568a3482e7a1d7fa00a7c23f246b5684
- Lasna: https://lasna.reactscan.net/tx/0x0357d17e95d7afe731a4dee54fb86d3467e06f07a671a4b5dd600bd66850307f
- Callback with Aave `Repay`: https://base-sepolia.blockscout.com/tx/0x5b383585f50ef812f330059d9487a3a4907b9fd3447857dfbdc8bed9a705b918

Tests: 54 Foundry tests pass (46 core, 8 for the Aave adapter).
