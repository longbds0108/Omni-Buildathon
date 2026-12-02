# xlmflow protecting an Aave V3 position, 2026-12-02

Protocol: Aave V3, official Base Sepolia market (pool `0x8bAB6d1b75f19e9eD9fCe8b9BD338844fF79aE27`, from bgd-labs/aave-address-book `AaveV3BaseSepolia`). Collateral WETH, debt USDC (variable). Borrower `0x6bf3015163467530b825e1167D63058c78C3e9Dc` (a throwaway testnet wallet).
xlmflow: AaveProtector `0xdB553cb591eDF3cB2b8646B70d87609E4bFbA501`, ReactiveRepay for this route `0x1F8A235387763A67E4f293E1bDFC65E149437120` (Lasna), RepayReceiver `0xE62D2B4Aba165fc05AE32A4c89e18B7A7b3B4a34`: the same ReactiveRepay and RepayReceiver code as the main deployment, unchanged.

Price signal: the xlmflow PriceOracle `0xE76e8B71035f299e7095EcA07F9Be31DDd260EdC` (owner pushes $1800 then $1650; trigger $1700). Aave's own valuation uses its oracle (Chainlink ETH/USD on testnet), which this stress price does not move: the demo shows the authenticated callback repaying the Aave debt and raising the Aave health factor, not an Aave-side price crash.

| Step | Chain | Result | Tx |
|---|---|---|---|
| PriceUpdated v98, $1650 | Base Sepolia | at or under the $1700 trigger | [0x3c11d5b6…](https://sepolia.basescan.org/tx/0x3c11d5b63f1fbf23dcdf1517601cdfea568a3482e7a1d7fa00a7c23f246b5684) |
| RepayRequested (origin tx, version, borrower) | Reactive Lasna | the Aave route's ReactiveRepay decided to repay | [0x0357d17e…](https://lasna.reactscan.net/tx/0x0357d17e95d7afe731a4dee54fb86d3467e06f07a671a4b5dd600bd66850307f) |
| Callback → AaveProtector → Pool.repay(onBehalfOf) | Base Sepolia | repaid **0.436112 USDC**: variable debt 3.270829 → 2.834717; health factor **1.3000 → 1.5000**; +8 blocks / 1 s; sent by 0xf9f61c1d3325e2d4abb55dd9e0db84f7a0d914b0 to the callback proxy | [0x5b383585…](https://sepolia.basescan.org/tx/0x5b383585f50ef812f330059d9487a3a4907b9fd3447857dfbdc8bed9a705b918) |

Read back from Aave (`getUserAccountData`, variable debt token): health factor 1.3000 → 1.5000, debt 3.270829 → 2.834717 USDC, xlmflow reserve 1.635414 → 1.199302 USDC.
