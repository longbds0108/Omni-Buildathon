# Reactive Network vs polling keeper, 2026-12-02

Two identical loans for borrower `0x1aE822ea8F683A5aa6717f701eFb6D5871dd8455`: 1 mCOL against 1,000 mUSD, reserve 300 mUSD, repay limit 300 mUSD per call, trigger $1350.00, target 150%.

- **Reactive arm:** production LendingVault `0xd5ABd5780E7340ECACCbEE0D34bE9c8a9e2aCd28`, repaid by ReactiveRepay on Lasna through the callback proxy.
- **Keeper arm:** fixture LendingVault `0x7e8af6Dd43893B66A431eA965b4EEA6Bf6DA8375` (same contract code, tokens and PriceOracle), repaid by a polling keeper (wallet `0xF9642B695D4DDf58599c953a791F94c2e96b6a57`, the fixture's receiver). The keeper applies ReactiveRepay's decision (once per oracle version, price at or under the trigger) and calls the same `autoRepay`, so the on-chain policy is identical. Differences: the keeper sees only the newest version at each poll, and signs locally with no relay.

Run with `node bench/compare.mjs`. Raw data: [reps.json](reps.json).

## Fixed in advance

| Parameter | Value |
|---|---|
| Start price, drop 1, drop 2 | $1650.00 → $1350.00 (hits the trigger: 135%) → $1150.00 (a loan not yet repaid falls to 115%, under 120%) |
| Drop schedule | drop 1 at arm time + 15 s, drop 2 after the repetition's planned gap (default 10 s; see [schedule.json](schedule.json)), wall clock; the blocks they were mined in are below |
| Keeper schedule | polls every *period* seconds on a clock fixed before the drops: first poll after drop 1 at (1 − phase) × period |
| Liquidator | right after drop 2 lands, checks `isLiquidatable` on both loans and sends `liquidate` when true |
| Observation | 25 s after drop 2 |

## Results

## By configuration

| Keeper config | Runs | Reactive above 120% at drop 2 | Keeper above 120% at drop 2 | Keeper reached the threshold | Keeper liquidated (receipt confirmed) | Reactive liquidated |
|---|---|---|---|---|---|---|
| 2 s · phase 0.25 · gap 6 s | 2 | 2/2 | 0/2 | 2 | 2 | 0 |
| 12 s · phase 0.25 · gap 6 s | 2 | 2/2 | 0/2 | 2 | 2 | 0 |
| 2 s · phase 0.75 · gap 6 s | 2 | 2/2 | 2/2 | 0 | 0 | 0 |
| 12 s · phase 0.75 · gap 6 s | 2 | 2/2 | 2/2 | 0 | 0 | 0 |
| 2 s · phase 0.25 · gap 15 s | 1 | 1/1 | 1/1 | 0 | 0 | 0 |
| 12 s · phase 0.25 · gap 15 s | 1 | 1/1 | 1/1 | 0 | 0 | 0 |
| 2 s · phase 0.75 · gap 15 s | 1 | 1/1 | 1/1 | 0 | 0 | 0 |
| 12 s · phase 0.75 · gap 15 s | 1 | 1/1 | 1/1 | 0 | 0 | 0 |
| **All** | 12 | 12/12 | 8/12 | 4 | 4 | 0 |

Failed repetitions: 0.

| First repay after drop 1 | Samples | p50 blocks | p95 blocks | p50 s | p95 s |
|---|---|---|---|---|---|
| Reactive | 12 of 12 | 7.5 | 9.0 | 1.5 | 2.0 |
| Keeper | 8 of 12 | 23.5 | 43.2 | 5.0 | 8.2 |

Quantiles by linear interpolation; with these sample sizes p95 is close to the maximum. Samples count only repetitions where that arm repaid after drop 1 before the observation ended (a keeper loan liquidated first has none). Seconds are Base Sepolia block timestamps (1 s resolution), measured the same way for both arms: repay block − drop 1 block.

## Every repetition

| # | Keeper period / phase / first poll after drop 1 | Planned gap · drops mined (blocks / s apart) | Reactive: first repay after drop 1 | Keeper: first repay after drop 1 | Reactive at drop 2 | Keeper at drop 2 | Reactive final | Keeper final |
|---|---|---|---|---|---|---|---|---|
| 1 | 2 s / 0.25 / 1.5 s | 6 s · 26 / 5 | 6 blocks / 1 s [0xd9894654…](https://sepolia.basescan.org/tx/0xd9894654feff9c0094307b81c3e2c6e4dbcff8d6a58c70810a16a8d92105f589) | none before the end | stayed above 120% (127.77% at drop 2) | **liquidated** [0x79536a8c…](https://sepolia.basescan.org/tx/0x79536a8cc78a0774cf46ccf2b42ca8cf4eae70218f098b7d179321beffcf5816) | debt 766.67, reserve 66.67, 150.00% | closed by liquidation |
| 2 | 12 s / 0.25 / 9 s | 6 s · 29 / 5 | 5 blocks / 1 s [0x7d50b007…](https://sepolia.basescan.org/tx/0x7d50b007fca8fe79f5c5c75263e90341dd6e691a8a6f217ff94655fcc5ee724f) | none before the end | stayed above 120% (127.77% at drop 2) | **liquidated** [0x9b72028d…](https://sepolia.basescan.org/tx/0x9b72028d805a746cfea9498641e2437471db573e85f42f671a2a6d8e7d7652a7) | debt 766.67, reserve 66.67, 150.00% | closed by liquidation |
| 3 | 2 s / 0.75 / 0.5 s | 6 s · 29 / 6 | 5 blocks / 1 s [0xcf3c8184…](https://sepolia.basescan.org/tx/0xcf3c818468f42a2b1aabfc3c3b541edff1f89098fbde4e8baec3b491ac135958) | 24 blocks / 5 s [0x54f29595…](https://sepolia.basescan.org/tx/0x54f29595e79710f1071c0b77c7703d761f55254f8bec6d258be4fb6cf92509e9) | stayed above 120% (127.77% at drop 2) | stayed above 120% (127.77% at drop 2) | debt 766.67, reserve 66.67, 150.00% | debt 766.67, reserve 66.67, 150.00% |
| 4 | 12 s / 0.75 / 3 s | 6 s · 29 / 5 | 8 blocks / 1 s [0xb5d8d929…](https://sepolia.basescan.org/tx/0xb5d8d9299ae040540e89bcb3cf820b68ac75f9b64145def8e34d3890e52a234d) | 19 blocks / 3 s [0xd2ddd3e8…](https://sepolia.basescan.org/tx/0xd2ddd3e8a19b458dae7e3ee0ff9ddde095eb9e1d337c1e395c99f86f44167d05) | stayed above 120% (127.77% at drop 2) | stayed above 120% (127.77% at drop 2) | debt 766.67, reserve 66.67, 150.00% | debt 766.67, reserve 66.67, 150.00% |
| 5 | 2 s / 0.25 / 1.5 s | 15 s · 73 / 15 | 7 blocks / 1 s [0x2a02ec11…](https://sepolia.basescan.org/tx/0x2a02ec1182afbc5bf4b7db192b64a83a522bd03a3da922f0a36557f6b5b04b64) | 27 blocks / 5 s [0xd3bbb452…](https://sepolia.basescan.org/tx/0xd3bbb45259ee0d2092a07f93a59468bafad444016c3008a7c12ceb6ee21bafc0) | stayed above 120% (127.77% at drop 2) | stayed above 120% (127.77% at drop 2) | debt 766.67, reserve 66.67, 150.00% | debt 766.67, reserve 66.67, 150.00% |
| 6 | 12 s / 0.25 / 9 s | 15 s · 74 / 15 | 9 blocks / 2 s [0xc984abf3…](https://sepolia.basescan.org/tx/0xc984abf352f4f070b59042dfe71abfadd7915eeb4164e98fcc0f9c84a1d41945) | 52 blocks / 10 s [0x527ed01d…](https://sepolia.basescan.org/tx/0x527ed01da1109392357edd3fdb36735c43b6f3dde23255dcfd75d3f4e3820039) | stayed above 120% (127.77% at drop 2) | stayed above 120% (127.77% at drop 2) | debt 766.67, reserve 66.67, 150.00% | debt 766.67, reserve 66.67, 150.00% |
| 7 | 2 s / 0.75 / 0.5 s | 15 s · 75 / 15 | 7 blocks / 2 s [0xb387b56a…](https://sepolia.basescan.org/tx/0xb387b56a244eed643ae9d64ede12a253ff25b98f6468d21c0362afb037d94033) | 24 blocks / 5 s [0x277a290a…](https://sepolia.basescan.org/tx/0x277a290a3ab0a27fd851fbed039d295eb985db6e7962584d360b386cb08f6be3) | stayed above 120% (127.77% at drop 2) | stayed above 120% (127.77% at drop 2) | debt 766.67, reserve 66.67, 150.00% | debt 766.67, reserve 66.67, 150.00% |
| 8 | 12 s / 0.75 / 3 s | 15 s · 75 / 15 | 8 blocks / 2 s [0xca63d132…](https://sepolia.basescan.org/tx/0xca63d132b4460b2bb39f59051d40bd943f57220849ecff88d8c2338a33288344) | 17 blocks / 4 s [0xa4fbd506…](https://sepolia.basescan.org/tx/0xa4fbd50636e64cc6275aa592fe4c3bf228a8dfae644a16084ccfbdaa257c5cd0) | stayed above 120% (127.77% at drop 2) | stayed above 120% (127.77% at drop 2) | debt 766.67, reserve 66.67, 150.00% | debt 766.67, reserve 66.67, 150.00% |
| 9 | 2 s / 0.25 / 1.5 s | 6 s · 29 / 6 | 8 blocks / 2 s [0xf6f78201…](https://sepolia.basescan.org/tx/0xf6f78201c35dc5be688bd189fe0c18c8cc03b686adb924299429e9ad51d07750) | none before the end | stayed above 120% (127.77% at drop 2) | **liquidated** [0xf4a4a653…](https://sepolia.basescan.org/tx/0xf4a4a653d3efbdb148e3c9e0f09d19e70a3d87011f209f63db93259367b2d02c) | debt 766.67, reserve 66.67, 150.00% | closed by liquidation |
| 10 | 12 s / 0.25 / 9 s | 6 s · 28 / 6 | 9 blocks / 2 s [0x4d12bf64…](https://sepolia.basescan.org/tx/0x4d12bf643ae7fa564fe8e74bca02416ebe5db6d122203ef380d530a7be2c0857) | none before the end | stayed above 120% (127.77% at drop 2) | **liquidated** [0x0a32471a…](https://sepolia.basescan.org/tx/0x0a32471a4068d5375b16f5139107978632f849f8df96db2bdb867532f49af849) | debt 766.67, reserve 66.67, 150.00% | closed by liquidation |
| 11 | 2 s / 0.75 / 0.5 s | 6 s · 28 / 6 | 3 blocks / 1 s [0xf88fbd3e…](https://sepolia.basescan.org/tx/0xf88fbd3e63e9035b100ab8756afa138333d88ac960f1befec8990142257e9a11) | 23 blocks / 5 s [0x92ec8cc8…](https://sepolia.basescan.org/tx/0x92ec8cc8565a765a07d9968cb28ea7816b9154a70fc44d24a5c0648b242157d3) | stayed above 120% (127.77% at drop 2) | stayed above 120% (127.77% at drop 2) | debt 766.67, reserve 66.67, 150.00% | debt 766.67, reserve 66.67, 150.00% |
| 12 | 12 s / 0.75 / 3 s | 6 s · 30 / 6 | 9 blocks / 2 s [0x08f7c2ad…](https://sepolia.basescan.org/tx/0x08f7c2adf888aa13d35ac1af12329230f072a19795f3fff937909db4e613efcd) | 17 blocks / 4 s [0x0e5d43cc…](https://sepolia.basescan.org/tx/0x0e5d43cc967932744442d08e4ecd12e155f1628200ff3f54c90e9807e3d80b1e) | stayed above 120% (127.77% at drop 2) | stayed above 120% (127.77% at drop 2) | debt 766.67, reserve 66.67, 150.00% | debt 766.67, reserve 66.67, 150.00% |

Drop transactions: #1 [0x0da6a621…](https://sepolia.basescan.org/tx/0x0da6a6215ff63ff082c001d90d80d777ddb148390b528192e15abd8cefc7a57b) / [0xb260a4ec…](https://sepolia.basescan.org/tx/0xb260a4ece0e971f18b3fc85eb4e21c114157f3cc83fbd311b655bdc91bf0cd02) · #2 [0x7473fef7…](https://sepolia.basescan.org/tx/0x7473fef7b5ce1e4df612c0b7001b592077fa4bfe54ce5baeb654addfa3e3d72d) / [0x3adace6e…](https://sepolia.basescan.org/tx/0x3adace6e16ba4f3a3e7e86f4327c2aa400455898dda398642791c3e54dbbd9bf) · #3 [0x120fa19b…](https://sepolia.basescan.org/tx/0x120fa19bd5f987e22316c6ca46b62ac495851234492024058bb5f462a38b1018) / [0xfae44ce2…](https://sepolia.basescan.org/tx/0xfae44ce20ac2f211968ed45bf89f603ba7667223f58baa0c98789b542477c779) · #4 [0x1cfed558…](https://sepolia.basescan.org/tx/0x1cfed558f44190c5c20f2dc12998ae4b41641d905857d97bd7e7c0607dd5039c) / [0xe6f00f54…](https://sepolia.basescan.org/tx/0xe6f00f54e50a4ae0f663ec4cdbcef711ed1f57ce77ee503bda34a75c1f572e5b) · #5 [0x75005dad…](https://sepolia.basescan.org/tx/0x75005dad84c3678743ea71bd8e671c752d86cdd7452886ae7f7cc2842f50e717) / [0x19b0568e…](https://sepolia.basescan.org/tx/0x19b0568eda5535e4d99aac740a2a81c272d542114ef99a70b681a406c07f5447) · #6 [0x28a54370…](https://sepolia.basescan.org/tx/0x28a54370940a014c8cefef52ad9ee3541205cb2fbe667148d7ff09d0d6178882) / [0xe85b0516…](https://sepolia.basescan.org/tx/0xe85b0516e96d7c08c2c88e4b18617bf97aff087b194c2e4619d64409157e1993) · #7 [0xc84e5cc5…](https://sepolia.basescan.org/tx/0xc84e5cc5a302928baec42880bd29c0d376bd7164b88ea2ee97ca73ad09c54868) / [0x48578b8d…](https://sepolia.basescan.org/tx/0x48578b8de7d93b55813112dc648a718852918709c4a82b71f4df4646591cfab9) · #8 [0xad3256a7…](https://sepolia.basescan.org/tx/0xad3256a7fbf1b8e7f7fbf2b648bdc19fa76cb5030181d0500bb2630642773f58) / [0x671a84f2…](https://sepolia.basescan.org/tx/0x671a84f2e4a24cc1fadf6d0fe8968c6a4cb15c9645fa695499fd92f54e2d182f) · #9 [0xc7496765…](https://sepolia.basescan.org/tx/0xc7496765447b9bb31db4a78d1d5a61ab48d960f98b3ea84db8392f7967cef003) / [0x5d30bc21…](https://sepolia.basescan.org/tx/0x5d30bc213d256957dee700c60fdb2733c00d39d1bc9aba33c680a14154e5f8d0) · #10 [0x5d7e94d5…](https://sepolia.basescan.org/tx/0x5d7e94d5937a4c315cff5ca57197e0cd666c19198f8028ecfffe2ddbdb72904c) / [0x00587387…](https://sepolia.basescan.org/tx/0x00587387d205bb0fbe006a2d7e65c80b775054a0a5fc9b7e96e4be8e3c2730f7) · #11 [0x9942fd9d…](https://sepolia.basescan.org/tx/0x9942fd9d3e3e66ab6d7a3bfd83ff7394032b5cb38b7ba8d6bddea9c2a5e8ae65) / [0xad5c88fa…](https://sepolia.basescan.org/tx/0xad5c88fa927e3356b8e43155984fc9582de7bc90d230af00588463e3ecac6fdf) · #12 [0x3a63a623…](https://sepolia.basescan.org/tx/0x3a63a623d6b132a617db6e4bc34d8d7d51b6b2bb474c13a4a00656b4f0c4aee9) / [0x9d2dabb8…](https://sepolia.basescan.org/tx/0x9d2dabb8338e145a2e2bfcb50fcd40a60cf089f6b9a5c69ac702655659679a53).

Keeper latency has two parts: detection (waiting for the next poll, plus the public RPC catching up with the sequencer) and inclusion of the keeper's own transaction. The keeper reads logs from the manifest RPC and sends to the public Base Sepolia endpoint, the same endpoints the price updates use; a keeper on a private RPC or a websocket subscription would detect sooner, but would still wait for its next poll.

"Liquidated" appears only with a successful `liquidate` transaction. "Reached the liquidation threshold" means the ratio at drop 2, from the vault's own repay events, was under 120% without a successful liquidation.
