# DoraHacks update (2 Dec 2026)

Paste-ready text for the build page. Every number comes from `bench/results/2026-12-02-*` and links to the explorers in the README.

---

**Update: benchmark, keeper comparison and late-callback tests**

**What we measured.** We ran a 20-run benchmark on the live deployment (Base Sepolia → Reactive Lasna → Base Sepolia). Each run pushes one oracle price and follows the loop by event data only: the price transaction's hash and oracle version are indexed in `RepayRequested` on Lasna and in `AutoRepaid` / `CallbackSkipped` on Base Sepolia. Results: 16 repaid, 3 safe skips (`NothingToRepay`), 1 price above the trigger with no request by design, 0 failed, 0 timed out. Over the 19 full loops, latency (callback block − price block, both on Base Sepolia) was **p50 6 blocks / 1 s and p95 7.1 blocks / 2 s** (linear interpolation; the maximum was 8 blocks / 2 s), at a measured 0.201 s per block. Raw CSV/JSON with all three tx hashes per run, balances before and after, and planned vs actual repay: `bench/results/2026-12-02-loops/`.

**Reactive vs a polling keeper.** Two identical loans (1 mCOL / 1,000 mUSD, reserve 300, trigger $1,350). The keeper arm uses a second vault with the same contract code, tokens and oracle, and calls the same `autoRepay` with the same decision rule. Two drops were scheduled in advance: $1,650 → $1,350, then $1,150 about 10 s later. A liquidator tried both loans right after the second drop. In all 4 repetitions the Reactive loan was repaid 3–9 blocks (1–2 s) after the first drop and stayed above 120%. A keeper polling every 30 s had not acted by the second drop: its loan sat at 115% and was **liquidated** in both repetitions (successful `liquidate` transactions linked in the README). Keepers polling every 12 s and 2 s repaid in 7 s and 5 s and kept their loans safe. A fast enough keeper can keep up in this setup; the Reactive loop did so with no polling interval to tune. Data: `bench/results/2026-12-02-compare*/`.

**Late and repeated callbacks.** We added 9 regression tests (46 in total, all passing). They cover a manual partial repay while the callback is in flight (the vault repays only the remaining gap), and a manual repay back to safety, a liquidation, a reserve withdrawal or a loan closure before the callback lands (skipped, nothing moves). They also cover a short reserve shared by two requests (spent once), two close requests delivered newest first (debited once), and the same callback delivered three times or the same borrower twice in one batch (repaid once). Each test checks debt, reserve, position state and the vault's books, not only events. No product logic needed changing.

Reproduce: `cd bench && npm install && node loops.mjs` and `node compare.mjs` (signers come from the environment; see README → *Verify it in two minutes*).
