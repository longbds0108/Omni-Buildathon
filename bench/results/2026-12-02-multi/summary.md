# One price update, nine eligible loans, two callbacks: 2026-12-02

Production deployment: LendingVault `0xd5ABd5780E7340ECACCbEE0D34bE9c8a9e2aCd28`, PriceOracle `0xE76e8B71035f299e7095EcA07F9Be31DDd260EdC`, ReactiveRepay `0xc05A1f041a42FFa96FC24a3aeBc576b1157aA7F6` (8 borrowers per callback, 32 routes), RepayReceiver `0x0cC583c6C2A5Fb0927F8434bC3b3Bd1c0dFe11c1`.
Run with `node bench/multi.mjs`. Raw data: [runs.json](runs.json), [borrowers.csv](borrowers.csv).

## Fixture (identical at the start of every run)

Ten fixture wallets, each 1 mCOL against 1,100 mUSD, opened at $1,900 (172.73%). Then one price update to **$1,500**: 136.36%, target debt 1,000, gap 100.

| Loans | Trigger | Reserve | Cap per repay | Expected at $1,500 |
|---|---|---|---|---|
| 7 | $1,600 | 300 | 300 | repay 100 → 150% |
| 1 (reserve-limited) | $1,600 | 40 | 300 | repay 40, the whole reserve → 141.50% |
| 1 (cap-limited) | $1,600 | 300 | 60 | repay 60 → 144.23% |
| 1 (out of trigger) | $1,400 | 300 | 300 | no request, nothing moves |

The public demo loans have a $1,350 trigger, so a $1,500 price never makes them eligible. Before each price update the script waits until `triggerOf` on Lasna returns every fixture rule. Each borrower is checked against the vault math (planned = min(gap, reserve, cap)), the AutoRepaid event and the position read after the run: requested and answered exactly once, repay = plan, never above reserve or cap, debt and reserve moved by exactly the repay.

## Runs

| Run | Price update | Lasna tx | Callback #1 | Callback #2 | Last callback | Borrowers passing every check | Result |
|---|---|---|---|---|---|---|---|
| 1 | v56 [0x28fa7af7…](https://sepolia.basescan.org/tx/0x28fa7af783e996dd76db7da5fddf1f041837038f5fa96a93bbb5b247e8e3e97e) | [0xe0c381da…](https://lasna.reactscan.net/tx/0xe0c381da9858f684118b8f91ed3e2c5b772a4a84fce86af828b821f24462fe7a) | [0x4f813885…](https://sepolia.basescan.org/tx/0x4f813885265325a59b01fb0839c2bff1e0a5399ef20c9b06cc0d612ebde42bce) 8 loans, +8 blocks / 2 s | [0xa8e2523c…](https://sepolia.basescan.org/tx/0xa8e2523cf0d38a732af24ce02e80d3888d7fd42c1d3461d110dfa504fb4ec27a) 1 loans, +9 blocks / 2 s | +9 blocks / 2 s | 10/10 | ok |
| 2 | v58 [0xaccc5511…](https://sepolia.basescan.org/tx/0xaccc551138d24d9bc8adf449d97e056a2dbd1c8c83a063fbe6504d9c3e3e578f) | [0x1bbd6050…](https://lasna.reactscan.net/tx/0x1bbd60502efb67609e4d138d4be5016f0262c138d6b2b3647de9cb3fa8c9c800) | [0xc8a5ce4d…](https://sepolia.basescan.org/tx/0xc8a5ce4d732fa979723fb6f2bee332101d017ad82ec9afcdec0e720da0757a07) 8 loans, +3 blocks / 1 s | [0xab6c9fd9…](https://sepolia.basescan.org/tx/0xab6c9fd914a229190fa6efe3597b71e5d6bba222ba9f4db54fcfd9a11da0f2af) 1 loans, +4 blocks / 1 s | +4 blocks / 1 s | 10/10 | ok |
| 3 | v60 [0x39c5fb90…](https://sepolia.basescan.org/tx/0x39c5fb901dde9e7ccd049747f1e56df14a5456b7d02097c313b442bd72c30bc4) | [0xe3e9ec34…](https://lasna.reactscan.net/tx/0xe3e9ec34554ac08266d4ca0c73505b18c0145e9a7089e11ae4833a361b156f2f) | [0xdc76a62d…](https://sepolia.basescan.org/tx/0xdc76a62d5ac26fa00ce0434cb0ce10f125058322e2e940f169335d8ebf011e8a) 8 loans, +7 blocks / 2 s | [0x01eee81e…](https://sepolia.basescan.org/tx/0x01eee81e00db05baa9d8647ea35498050e8978451591309cc4512f493251e353) 1 loans, +8 blocks / 2 s | +8 blocks / 2 s | 10/10 | ok |

Latency = callback block timestamp − price block timestamp (Base Sepolia, 1 s resolution), with the block distance. Sample size: 3 run(s).

## Every loan, every run

| Run | Borrower | Role | Trigger | Reserve | Cap | Debt | Ratio | Planned | Actual | Callback | Outcome | Checks |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `0x8611BA…` | full repay | $1600.00 | 300.00 → 200.00 | 300.00 | 1100.00 → 1000.00 | 136.36% → 150.00% | 100.00 | 100.00 | #1 | repaid | all pass |
| 1 | `0x34f6Be…` | full repay | $1600.00 | 300.00 → 200.00 | 300.00 | 1100.00 → 1000.00 | 136.36% → 150.00% | 100.00 | 100.00 | #1 | repaid | all pass |
| 1 | `0x898e1a…` | full repay | $1600.00 | 300.00 → 200.00 | 300.00 | 1100.00 → 1000.00 | 136.36% → 150.00% | 100.00 | 100.00 | #1 | repaid | all pass |
| 1 | `0x16186C…` | full repay | $1600.00 | 300.00 → 200.00 | 300.00 | 1100.00 → 1000.00 | 136.36% → 150.00% | 100.00 | 100.00 | #1 | repaid | all pass |
| 1 | `0x0E333C…` | full repay | $1600.00 | 300.00 → 200.00 | 300.00 | 1100.00 → 1000.00 | 136.36% → 150.00% | 100.00 | 100.00 | #1 | repaid | all pass |
| 1 | `0x055442…` | full repay | $1600.00 | 300.00 → 200.00 | 300.00 | 1100.00 → 1000.00 | 136.36% → 150.00% | 100.00 | 100.00 | #1 | repaid | all pass |
| 1 | `0xCa5C99…` | full repay | $1600.00 | 300.00 → 200.00 | 300.00 | 1100.00 → 1000.00 | 136.36% → 150.00% | 100.00 | 100.00 | #2 | repaid | all pass |
| 1 | `0x298E2f…` | reserve-limited | $1600.00 | 40.00 → 0.00 | 300.00 | 1100.00 → 1060.00 | 136.36% → 141.50% | 40.00 | 40.00 | #1 | repaid | all pass |
| 1 | `0x86B9Bb…` | cap-limited | $1600.00 | 300.00 → 240.00 | 60.00 | 1100.00 → 1040.00 | 136.36% → 144.23% | 60.00 | 60.00 | #1 | repaid | all pass |
| 1 | `0x8D7fb4…` | out of trigger | $1400.00 | 300.00 → 300.00 | 300.00 | 1100.00 → 1100.00 | 136.36% → 136.36% | 0.00 | 0.00 | — | not requested (above trigger) | all pass |
| 2 | `0x8611BA…` | full repay | $1600.00 | 300.00 → 200.00 | 300.00 | 1100.00 → 1000.00 | 136.36% → 150.00% | 100.00 | 100.00 | #2 | repaid | all pass |
| 2 | `0x34f6Be…` | full repay | $1600.00 | 300.00 → 200.00 | 300.00 | 1100.00 → 1000.00 | 136.36% → 150.00% | 100.00 | 100.00 | #1 | repaid | all pass |
| 2 | `0x898e1a…` | full repay | $1600.00 | 300.00 → 200.00 | 300.00 | 1100.00 → 1000.00 | 136.36% → 150.00% | 100.00 | 100.00 | #1 | repaid | all pass |
| 2 | `0x16186C…` | full repay | $1600.00 | 300.00 → 200.00 | 300.00 | 1100.00 → 1000.00 | 136.36% → 150.00% | 100.00 | 100.00 | #1 | repaid | all pass |
| 2 | `0x0E333C…` | full repay | $1600.00 | 300.00 → 200.00 | 300.00 | 1100.00 → 1000.00 | 136.36% → 150.00% | 100.00 | 100.00 | #1 | repaid | all pass |
| 2 | `0x055442…` | full repay | $1600.00 | 300.00 → 200.00 | 300.00 | 1100.00 → 1000.00 | 136.36% → 150.00% | 100.00 | 100.00 | #1 | repaid | all pass |
| 2 | `0xCa5C99…` | full repay | $1600.00 | 300.00 → 200.00 | 300.00 | 1100.00 → 1000.00 | 136.36% → 150.00% | 100.00 | 100.00 | #1 | repaid | all pass |
| 2 | `0x298E2f…` | reserve-limited | $1600.00 | 40.00 → 0.00 | 300.00 | 1100.00 → 1060.00 | 136.36% → 141.50% | 40.00 | 40.00 | #1 | repaid | all pass |
| 2 | `0x86B9Bb…` | cap-limited | $1600.00 | 300.00 → 240.00 | 60.00 | 1100.00 → 1040.00 | 136.36% → 144.23% | 60.00 | 60.00 | #1 | repaid | all pass |
| 2 | `0x8D7fb4…` | out of trigger | $1400.00 | 300.00 → 300.00 | 300.00 | 1100.00 → 1100.00 | 136.36% → 136.36% | 0.00 | 0.00 | — | not requested (above trigger) | all pass |
| 3 | `0x8611BA…` | full repay | $1600.00 | 300.00 → 200.00 | 300.00 | 1100.00 → 1000.00 | 136.36% → 150.00% | 100.00 | 100.00 | #1 | repaid | all pass |
| 3 | `0x34f6Be…` | full repay | $1600.00 | 300.00 → 200.00 | 300.00 | 1100.00 → 1000.00 | 136.36% → 150.00% | 100.00 | 100.00 | #1 | repaid | all pass |
| 3 | `0x898e1a…` | full repay | $1600.00 | 300.00 → 200.00 | 300.00 | 1100.00 → 1000.00 | 136.36% → 150.00% | 100.00 | 100.00 | #1 | repaid | all pass |
| 3 | `0x16186C…` | full repay | $1600.00 | 300.00 → 200.00 | 300.00 | 1100.00 → 1000.00 | 136.36% → 150.00% | 100.00 | 100.00 | #1 | repaid | all pass |
| 3 | `0x0E333C…` | full repay | $1600.00 | 300.00 → 200.00 | 300.00 | 1100.00 → 1000.00 | 136.36% → 150.00% | 100.00 | 100.00 | #1 | repaid | all pass |
| 3 | `0x055442…` | full repay | $1600.00 | 300.00 → 200.00 | 300.00 | 1100.00 → 1000.00 | 136.36% → 150.00% | 100.00 | 100.00 | #1 | repaid | all pass |
| 3 | `0xCa5C99…` | full repay | $1600.00 | 300.00 → 200.00 | 300.00 | 1100.00 → 1000.00 | 136.36% → 150.00% | 100.00 | 100.00 | #1 | repaid | all pass |
| 3 | `0x298E2f…` | reserve-limited | $1600.00 | 40.00 → 0.00 | 300.00 | 1100.00 → 1060.00 | 136.36% → 141.50% | 40.00 | 40.00 | #1 | repaid | all pass |
| 3 | `0x86B9Bb…` | cap-limited | $1600.00 | 300.00 → 240.00 | 60.00 | 1100.00 → 1040.00 | 136.36% → 144.23% | 60.00 | 60.00 | #2 | repaid | all pass |
| 3 | `0x8D7fb4…` | out of trigger | $1400.00 | 300.00 → 300.00 | 300.00 | 1100.00 → 1100.00 | 136.36% → 136.36% | 0.00 | 0.00 | — | not requested (above trigger) | all pass |
