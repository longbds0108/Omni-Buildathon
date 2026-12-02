# Reactive Network vs polling keeper, 2026-12-02

Two identical loans for borrower `0x1aE822ea8F683A5aa6717f701eFb6D5871dd8455`: 1 mCOL against 1,000 mUSD, reserve 300 mUSD, repay limit 300 mUSD per call, trigger $1350.00, target 150%.

- **Reactive arm:** production LendingVault `0xd5ABd5780E7340ECACCbEE0D34bE9c8a9e2aCd28`, repaid by ReactiveRepay on Lasna through the callback proxy.
- **Keeper arm:** fixture LendingVault `0x7e8af6Dd43893B66A431eA965b4EEA6Bf6DA8375` (same contract code, tokens and PriceOracle), repaid by a polling keeper (wallet `0xF9642B695D4DDf58599c953a791F94c2e96b6a57`, the fixture's receiver). The keeper applies ReactiveRepay's decision (once per oracle version, price at or under the trigger) and calls the same `autoRepay`, so the on-chain policy is identical. Differences: the keeper sees only the newest version at each poll, and signs locally with no relay.

Run with `node bench/compare.mjs`. Raw data: [reps.json](reps.json).

## Fixed in advance

| Parameter | Value |
|---|---|
| Start price, drop 1, drop 2 | $1650.00 → $1350.00 (hits the trigger: 135%) → $1150.00 (a loan not yet repaid falls to 115%, under 120%) |
| Drop schedule | drop 1 at arm time + 15 s, drop 2 10 s after drop 1 (wall clock; inclusion blocks below) |
| Keeper schedule | polls every *period* seconds on a clock fixed before the drops: first poll after drop 1 at (1 − phase) × period |
| Liquidator | right after drop 2 lands, checks `isLiquidatable` on both loans and sends `liquidate` when true |
| Observation | 30 s after drop 2 |

## Results

| # | Keeper period / first poll after drop 1 | Drops (blocks / s apart) | Reactive: first repay after drop 1 | Keeper: first repay after drop 1 | Reactive at drop 2 | Keeper at drop 2 | Reactive final | Keeper final |
|---|---|---|---|---|---|---|---|---|
| 1 | 30 s / 15 s | 49 / 10 | 8 blocks / 2 s [0x211302d2…](https://sepolia.basescan.org/tx/0x211302d244322d4e19239293fed094f25732c27a66e6836ee82d1e1a7198b90e) | none before the end | stayed above 120% (127.77% at drop 2) | **liquidated** [0x87566207…](https://sepolia.basescan.org/tx/0x87566207209d8f40d3f46897d3f993f7ab22c0814aff78ec89f88a6240ff5846) | debt 766.67, reserve 66.67, 150.00% | closed by liquidation |

This repeats the 30-second keeper configuration of `../2026-12-02-compare/`. Same outcome: the Reactive loan was repaid 8 blocks / 2 s after drop 1 and stayed above 120%; the keeper loan was still at 115% when drop 2 landed and was liquidated.

Drop transactions: #1 [0x2cde08c0…](https://sepolia.basescan.org/tx/0x2cde08c0c1b4c403ff0f5d732df9c4723c82ecd88459d94b8797f75d81c12428) / [0xfa84b2e2…](https://sepolia.basescan.org/tx/0xfa84b2e24b81add86232938fcd0874b512e0b154e6d8ed1b5d994e2f12bb90e0).

"Liquidated" appears only with a successful `liquidate` transaction. "Reached the liquidation threshold" means the ratio at drop 2, from the vault's own repay events, was under 120% without a successful liquidation.
