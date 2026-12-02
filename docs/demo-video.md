# Video demo (2:33)

File: [`media/xlmflow-demo.mp4`](../media/xlmflow-demo.mp4). Quay ngày 2/12/2026 trên bản deploy testnet hiện tại (oracle `0x4799…30c8`, vault `0x45e4…1aEf`). Mọi giao dịch trong video là giao dịch thật trên Base Sepolia và Reactive Lasna. Chữ trên màn hình bằng tiếng Anh cho ban giám khảo.

Video gồm hai phần:

1. **Chạy trực tiếp (0:00–1:28):** một ví đẩy giá sập, Reactive tự trả nợ cho khoản có bảo vệ, khoản không bảo vệ bị thanh lý.
2. **Bằng chứng trên explorer (1:28–2:33):** một vòng lặp do round Chainlink thật kích hoạt (round 299735), không có giao dịch nào từ phía xlmflow, cùng số đo độ trễ.

## Các cảnh

| Thời gian | Màn hình | Chữ trên màn hình |
|---|---|---|
| 0:00 | Màn hình tiêu đề | "xlmflow · cross-chain Loan Margin flow · Reactive Omni Buildathon · Every Second Counts" |
| 0:04 | Trang chủ, cuộn xuống | "When the collateral price crashes, xlmflow repays part of the loan from the borrower's own reserve, before anyone can liquidate it." |
| 0:12 | Trang chủ: Lasna watches the price, Only trusted calls get in | "Base Sepolia → Reactive Lasna → Base Sepolia. No bot, no keeper, no clicks." |
| 0:19 | Overview, thẻ "Same crash, two loans" | "Two identical loans on the live deployment: 1 mCOL against 1,000 mUSD each. Only one turned protection on." |
| 0:28 | Protection, thẻ Triggers | "Each borrower sets their own trigger. ReactiveRepay on Lasna mirrors it from the vault's RouteUpdated event." |
| 0:35 | Kết nối ví, Push price → $1,150 | "A wallet pushes a stress crash: $1,666 → $1,150, −31% in one update." |
| 0:45 | Overview | "Both loans fall to 115%, under the 120% liquidation line. Reactive Lasna reacts…" |
| 0:47 | Overview: khoản có bảo vệ về 150%, khoản kia 115% | "…and the protected loan is repaid from its reserve back to 150% within seconds. The unprotected one is still at 115%." |
| 0:55 | Activity, Open loans → bấm Liquidate | "Under 120% anyone can liquidate: repay the debt, take the collateral plus a 5% bonus." |
| 1:08 | Overview: khoản không bảo vệ "closed" | "Same crash, two outcomes: the protected loan keeps all its collateral; the other one lost it to a liquidator." |
| 1:15 | Execution Details v5 → các kiểm tra → độ trễ | "Execution Details: price update → Lasna request → callback, joined by origin tx hash and oracle version." / "All ten vault checks passed before any funds moved. Latency: Base Sepolia block timestamps and block distance." |
| 1:28 | README trên GitHub, mục "Verify it in two minutes" | "In production nobody has to push a price: ReactiveRepay also subscribes to every Chainlink ETH/USD round on Base Sepolia." |
| 1:41 | Blockscout: giao dịch round 299735 | "Origin: a Chainlink transmitter calls transmit on the ETH/USD aggregator (round 299735). Not an xlmflow wallet." |
| 1:53 | Reactscan Lasna: giao dịch của ReactiveRepay (route Aave) | "Lasna, same round: Reactive delivers the AnswerUpdated log to ReactiveRepay, which requests the repay callback." |
| 2:05 | Blockscout: callback trên Aave V3 | "Callback on Aave V3, 9 blocks after the round: 0.436 USDC of the borrower's debt repaid, health factor 1.30 → 1.50." |
| 2:14 | Trang Docs, mục Latency | "Full-loop latency on Base Sepolia: p50 6 blocks / 1 s over 19 loops; Chainlink rounds 5–9 blocks." / "Against a polling keeper running the same code: keeper p50 5 s vs 1.5 s; its loan was liquidated in 4 of 12 runs, Reactive's never." |
| 2:27 | Màn hình kết | "Try it with your own wallet: test tokens, your own trigger, your own crash. github.com/longbds0108/Omni-Buildathon · /docs · /app" |

Thời gian là lúc cảnh bắt đầu, làm tròn đến giây.

## Giao dịch trong video

**Phần chạy trực tiếp (oracle v5, 2/12/2026 14:52 UTC):**

| Bước | Chain | Tx |
|---|---|---|
| Đẩy giá $1,150 (v5), block 66,506,412 | Base Sepolia | [`0x3f2c26fa…a9c78e`](https://sepolia.basescan.org/tx/0x3f2c26faea1ef20ef52f6df208c584f43b037c978dd6a5c103a999fc69a9c78e) |
| `RepayRequested`, block 9,782,425 | Reactive Lasna | [`0x3f4b51c2…5ad7bc5`](https://lasna.reactscan.net/tx/0x3f4b51c2d2929364fbbed0a4ada13ded16dba821e03348499d0b754d35ad7bc5) |
| `AutoRepaid` 233.333334 mUSD từ quỹ dự trữ: nợ 1,000 → 766.666666, quỹ 300 → 66.666666. Block 66,506,419, tức 7 block / 1 s sau khi đẩy giá | Base Sepolia | [`0xdb95a823…d55dd737`](https://sepolia.basescan.org/tx/0xdb95a8235dfc9a5d1f1dbad7cc5305a789652600e6b1cff5e78cd3c4d55dd737) |
| Thanh lý khoản không bảo vệ `0x7a70…`, block 66,506,491 | Base Sepolia | [`0xa985abf0…a6ad5ea7`](https://sepolia.basescan.org/tx/0xa985abf0b437caf0b002956cfb163ffdefb6e8a445c10f164a80510be3ad5ea7) |

**Phần bằng chứng (Chainlink round 299735, 2/12/2026 13:59:08 UTC):**

| Bước | Chain | Tx |
|---|---|---|
| `AnswerUpdated` round 299735, $1,678.53, gửi bởi transmitter Chainlink `0xC1d6…A2c6`. Block 66,490,396 | Base Sepolia | [`0x976efe96…2b9880696`](https://sepolia.basescan.org/tx/0x976efe96997c8e56d32bed2d5abf81bd322d6355975bcc9ed8301052b9880696) |
| `RepayRequested` của ReactiveRepay route Aave. Block 9,779,471 | Reactive Lasna | [`0x6e2b8d7b…61b96439`](https://lasna.reactscan.net/tx/0x6e2b8d7bce482c9732019182903dd78419bc5435268b3ed6c0fdbbed61b96439) |
| Callback trên Aave V3: trả 0.436094 USDC, health factor 1.3012 → 1.5000. Block 66,490,405, tức 9 block / 1 s sau round | Base Sepolia | [`0x002e70a4…7a3d6eaf`](https://sepolia.basescan.org/tx/0x002e70a48f8fdd89af25fef635b3fa49ac398a821aa89923824df4327a3d6eaf) |

Cùng round đó còn trả nợ cho vault (37.98 mUSD, 7 block). Hai round tiếp theo (299736, 299737) cũng được ghi lại. Tất cả có trong [bench/results/2026-12-02-chainlink](../bench/results/2026-12-02-chainlink/).

## Ghi chú

- Sau khi quay, oracle của xlmflow vẫn để ở $1,150 (v5) làm trạng thái cuối của demo. Khoản có bảo vệ đang ở 150%, khoản không bảo vệ đã bị thanh lý.
- Video được quay bằng trình duyệt tự động. Ví trong video ký giao dịch bằng keystore của ví demo trên máy; khoá riêng không đi vào trang web.
- Đã cắt bỏ khoảng màn hình đang tải dữ liệu (lúc trang hiện giá trị tạm "$0" và "No run for v5"), để video không cho thấy số liệu chưa có thật. Quảng cáo trên Blockscout được ẩn khi quay.
- Bản video cũ (2:02, quay 29/11/2026 trên bản deploy trước) vẫn còn trong lịch sử git.
