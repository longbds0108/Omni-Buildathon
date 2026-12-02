# Chainlink ETH/USD on Base Sepolia: what ReactiveRepay subscribes to

Measured on 2 Dec 2026 with `cast` against `https://base-sepolia-rpc.publicnode.com` (Base Sepolia, chain 84532). Nothing below is assumed; every value was read from the chain.

## Contracts

| | Address | Read |
|---|---|---|
| ETH/USD proxy (what Aave and `PriceOracle.feed` read) | `0x4aDC67696bA383F43DD60A9e78F2C97Fbbfc7cb1` | `description()` = "ETH / USD", `decimals()` = 8, `phaseId()` = 1 |
| Underlying aggregator (emits the events) | `0xa24A68DD788e1D7eb4CA517765CFb2b7e217e7a3` | `proxy.aggregator()` and `proxy.phaseAggregators(1)`; `typeAndVersion()` = "AccessControlledOffchainAggregator 4.0.0" (OCR1) |
| Aave V3 oracle source for WETH | `0x4aDC67696bA383F43DD60A9e78F2C97Fbbfc7cb1` | `AaveOracle(0x943b0dE1…41dF).getSourceOfAsset(WETH)`; `getAssetPrice(WETH)` = proxy `latestAnswer()` = 168004000000 at the time of reading |

The Aave V3 Base Sepolia market values WETH with the same proxy, so a loan protected on a Chainlink round is triggered by the same price Aave uses.

## The event

Each round is one `transmit` transaction from a Chainlink transmitter (example sender `0xC1d68A4DeD669248B5198a2F8959d9577A83A2c6`) to the aggregator, emitting three logs:

| Event | topic0 | Topics | Data |
|---|---|---|---|
| `NewTransmission(uint32 indexed aggregatorRoundId, int192 answer, address transmitter, int192[] observations, bytes observers, bytes32 rawReportContext)` | `0xf6a97944…d451` | 2 | 384 bytes |
| `NewRound(uint256 indexed roundId, address indexed startedBy, uint256 startedAt)` | `0x0109fc6f…0271` | 3 | 32 bytes |
| **`AnswerUpdated(int256 indexed current, uint256 indexed roundId, uint256 updatedAt)`** | **`0x0559884fd3a460db3073b7fc896cc77986f16e378210ded43186175bf646fc5f`** | **3** (topic1 = answer, 8 decimals, as int256; topic2 = aggregator round id) | **32 bytes** (updatedAt) |

ReactiveRepay subscribes to `AnswerUpdated` on the aggregator: a log arrives as `opCode` 3 with `data.length` 32. The aggregator round id in topic2 is not the proxy's round id: the proxy returns `(phaseId << 64) | aggregatorRoundId`. For round 299729 the proxy's `latestRoundData()` returned round id 18446744073709851345 = (1 << 64) + 299729. ReactiveRepay therefore stores the proxy's phase id (1) and converts, so the callback carries the id the vault reads back from the proxy.

Example `AnswerUpdated` transactions (aggregator round, answer, updatedAt):

| Round | Answer | updatedAt | Tx |
|---|---|---|---|
| 299102 | 1655.51254511 | 1796042273 | `0x56e69da38ce672e776c0c4cc7a2e511cebfff0fe280c3d6374d9c1770b791f74` |
| 299416 | 1705.92772062 | 1796117463 | `0x4d15d264080a2a0f3f54331e94cd893404b60fc7908d59daf71cefb0e522fecf` |
| 299729 | 1680.04 | 1796214536 | `0x4aedd4e8254bc61eb89393677d254a458bf33aa57131f843cad7b7bda92251c3` |

## Cadence on testnet

`AnswerUpdated` logs over the 48 hours before the measurement (rounds 299102 → 299729):

| | Value |
|---|---|
| Rounds | 628 in 47.9 h, about **315 per day** |
| Time between rounds | p10 33 s, **p50 167 s**, p90 703 s, max 1,231 s (31 gaps over 1,000 s) |
| Price move between consecutive rounds | median 0.166%, max 0.606% |

The feed updates often enough for a live demo: a new round arrives every 2–3 minutes in the middle of the distribution, and never more than about 20.5 minutes apart in this window. The testnet feed follows the real market price, so a demo cannot choose when or how far it moves; the stress path (`PriceOracle.pushPrice`) remains for crashes on demand.

## Consequences for the design

- ReactiveRepay reacts to every round, about 315 times a day, whether or not a loan is affected. Each reaction is paid in lREACT, so the contract's reserve has to cover that rate.
- The vault checks a Chainlink-sourced callback against the same proxy: the round id must still be the latest, the answer positive, `updatedAt` within one hour (block timestamps; the longest gap seen was 1,231 s) and the price at or under the borrower's trigger.
