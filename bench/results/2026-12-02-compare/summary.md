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
| 1 | 30 s / 15 s | 50 / 10 | 9 blocks / 2 s [0x869fe750…](https://sepolia.basescan.org/tx/0x869fe7501efc0ec797a2d3b193ba3fa097f6a3ab50a994971b8aeadb966faf96) | none before the end | stayed above 120% (127.77% at drop 2) | **liquidated** [0x02fbef63…](https://sepolia.basescan.org/tx/0x02fbef63343a214312252e342fc98be6fb8bd804e3e76829fa62e4fcb975c159) | debt 766.67, reserve 66.67, 150.00% | closed by liquidation |
| 2 | 12 s / 6 s | 58 / 12 | 3 blocks / 1 s [0x75d3cbd8…](https://sepolia.basescan.org/tx/0x75d3cbd8a64bd7682d060b12c73e96eb317ab06797e6cd4298b11087ee34273b) | 33 blocks / 7 s [0x3a364a62…](https://sepolia.basescan.org/tx/0x3a364a62d8e0e3b34a34b632c04f84f432be7e6613b3b12bdf82d7b713886574) | stayed above 120% (127.77% at drop 2) | stayed above 120% (127.77% at drop 2) | debt 766.67, reserve 66.67, 150.00% | debt 766.67, reserve 66.67, 150.00% |
| 3 | 2 s / 1 s | 50 / 10 | 7 blocks / 2 s [0x8daf4f8c…](https://sepolia.basescan.org/tx/0x8daf4f8cdaef0eda11de0c7ec14a7f4de8f36f35f6827a0ebaee79e33ba2b02c) | 23 blocks / 5 s [0xb533aede…](https://sepolia.basescan.org/tx/0xb533aede7a368a87be1bc9329669c41111be120650c5d2ba11693f67a373f0a2) | stayed above 120% (127.77% at drop 2) | stayed above 120% (127.77% at drop 2) | debt 766.67, reserve 66.67, 150.00% | debt 766.67, reserve 66.67, 150.00% |

## Reading the results

- **Reactive arm, 3 of 3 repetitions:** repaid after drop 1 within 3–9 blocks (1–2 s, Lasna round trip included), so when drop 2 landed it was at 127.77%, above 120%, and the liquidator could not touch it. After drop 2 it was repaid again to 150%.
- **Keeper polling every 30 s (first poll 15 s after drop 1, drop 2 after 10 s):** no repay before drop 2. The loan was at 115% when drop 2 landed and the liquidator's transaction succeeded. The keeper's poll at about 15 s found drop 2's version and sent `autoRepay`, but the loan was already gone. The same configuration repeated in `../2026-12-02-compare-repeat/` gave the same result.
- **Keeper polling every 12 s (first poll 6 s after drop 1):** repaid 33 blocks / 7 s after drop 1, before drop 2; not liquidatable.
- **Keeper polling every 2 s (first poll 1 s after drop 1):** repaid 23 blocks / 5 s after drop 1. Breakdown from the raw data: the price block was visible to the keeper's poll about 2.7 s after its timestamp (poll phase plus public-RPC lag), and the keeper's transaction took about 2.3 s to be mined, the same inclusion time as the price updates sent from this machine. The Reactive loop over the same drop took 7 blocks / 2 s.
- With a 10–12 s gap between drops, a keeper that polls faster than the gap keeps the loan out of liquidation in this setup; one that polls slower does not. The Reactive loop needed no tuning: it reacts to each log as it is emitted.

Drop transactions: #1 [0x524104aa…](https://sepolia.basescan.org/tx/0x524104aa324bbc8c8f133cbd9183ae06a50391ed6bb4f7f3aab489e253a3264f) / [0x72c52276…](https://sepolia.basescan.org/tx/0x72c52276207fdaa3ad60c867ed76b1c165d142cfee2f6247dd9b61f9f5416295) · #2 [0x02d66a8b…](https://sepolia.basescan.org/tx/0x02d66a8b26b26fb67e305c8e09835eb4ea6a3878c4310c8f48fa47a6b407a16c) / [0xabbdf72f…](https://sepolia.basescan.org/tx/0xabbdf72ff41adcd2b5b212bf60d4e5b8d42c4b3c959f47145cec6a37d4397d43) · #3 [0x51f7b346…](https://sepolia.basescan.org/tx/0x51f7b346665364254f7d8e4dd52a0337c3f74006a51fbb81b643e119d50a0096) / [0xd35309fe…](https://sepolia.basescan.org/tx/0xd35309fe7f6c0f27345bbc65b57299274b4ba5a9077221cf1927a249fbbbf21b).

"Liquidated" appears only with a successful `liquidate` transaction. "Reached the liquidation threshold" means the ratio at drop 2, from the vault's own repay events, was under 120% without a successful liquidation.
