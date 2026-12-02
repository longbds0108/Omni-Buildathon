# Video demo (2:35)

File: [`media/xlmflow-demo.mp4`](../media/xlmflow-demo.mp4). Quay ngày 2/12/2026 trên bản deploy testnet hiện tại (oracle `0x4799…30c8`, vault `0x45e4…1aEf`). Mọi giao dịch trong video là giao dịch thật trên Base Sepolia và Reactive Lasna. Chữ trên màn hình bằng tiếng Anh cho ban giám khảo.

Video gồm ba phần:

1. **Mở đầu (0:00–0:51):** một round Chainlink thật (round 299735) tự trả nợ cho cả khoản vay trong vault lẫn khoản vay trên Aave V3. Không có giao dịch nào từ phía xlmflow. Phần này quay trên Blockscout và Reactscan.
2. **Chạy trực tiếp (0:51–2:16):** cùng vòng lặp đó, kích hoạt theo yêu cầu. Một ví đẩy giá sập, Reactive tự trả nợ cho khoản có bảo vệ, khoản không bảo vệ bị thanh lý.
3. **Độ trễ và kết (2:16–2:35):** số đo độ trễ và so sánh với keeper trên trang Docs.

## Các cảnh

| Thời gian | Màn hình | Chữ trên màn hình |
|---|---|---|
| 0:00 | Màn hình tiêu đề | "xlmflow · One Chainlink round. Two loans repaid, on two protocols. No transaction from us." |
| 0:05 | Blockscout: giao dịch round 299735 | "Two loans were set up beforehand with a trigger above the market. At 13:59:08 UTC, Chainlink's own transmitter posts ETH/USD round 299735 ($1,678.53). Not an xlmflow wallet." |
| 0:16 | Reactscan Lasna: ReactiveRepay của vault | "Reactive Lasna, block 9,779,471: the round's AnswerUpdated log reaches the vault's ReactiveRepay, which requests a repay callback…" |
| 0:23 | Reactscan Lasna: ReactiveRepay của route Aave | "…and in the same Lasna block, the Aave route's ReactiveRepay requests its own." |
| 0:28 | Blockscout: callback của vault, rồi tab Logs | "Base Sepolia, 7 blocks / 1 s after the round: Reactive's callback proxy calls the vault." / "The vault's AutoRepaid log carries the round's tx hash and round id: 37.98 mUSD repaid from the reserve, ratio 145% → 150%." |
| 0:40 | Blockscout: callback trên Aave V3 | "Aave V3, 9 blocks / 1 s after the round: 0.436 USDC of the borrower's variable debt repaid, health factor 1.30 → 1.50." |
| 0:48 | Thẻ chuyển cảnh | "Same loop, on demand · A stress crash on the live dashboard: two identical loans, only one protected." |
| 0:51 | Trang chủ, cuộn xuống | "When the collateral price crashes, xlmflow repays part of the loan from the borrower's own reserve, before anyone can liquidate it." / "Base Sepolia → Reactive Lasna → Base Sepolia. No bot, no keeper, no clicks." |
| 1:06 | Overview, thẻ "Same crash, two loans" | "Two identical loans on the live deployment: 1 mCOL against 1,000 mUSD each. Only one turned protection on." |
| 1:15 | Protection, thẻ Triggers | "Each borrower sets their own trigger. ReactiveRepay on Lasna mirrors it from the vault's RouteUpdated event." |
| 1:22 | Kết nối ví, Push price → $1,150 | "A wallet pushes a stress crash: $1,666 → $1,150, −31% in one update." |
| 1:32 | Overview | "Both loans fall to 115%, under the 120% liquidation line. Reactive Lasna reacts…" |
| 1:34 | Overview: khoản có bảo vệ về 150%, khoản kia 115% | "…and the protected loan is repaid from its reserve back to 150% within seconds. The unprotected one is still at 115%." |
| 1:42 | Activity, Open loans → bấm Liquidate | "Under 120% anyone can liquidate: repay the debt, take the collateral plus a 5% bonus." |
| 1:55 | Overview: khoản không bảo vệ "closed" | "Same crash, two outcomes: the protected loan keeps all its collateral; the other one lost it to a liquidator." |
| 2:03 | Execution Details v5 → các kiểm tra → độ trễ | "Execution Details: price update → Lasna request → callback, joined by origin tx hash and oracle version." / "All ten vault checks passed before any funds moved. Latency: Base Sepolia block timestamps and block distance." |
| 2:16 | Trang Docs, mục Latency | "Latency, origin event → callback on Base Sepolia: p50 6 blocks / 1 s, p95 7.1 blocks / 2 s over 19 loops; Chainlink rounds 5–9 blocks." / "Against a polling keeper running the same repay: its first repay p50 5 s vs Reactive's 1.5 s; its loan was liquidated in 4 of 12 runs, Reactive's in none." |
| 2:29 | Màn hình kết | "Try it with your own wallet: test tokens, your own trigger, your own crash. github.com/longbds0108/Omni-Buildathon · For judges: top of the README · /docs · /app" |

Thời gian là lúc cảnh bắt đầu, làm tròn đến giây.

## Giao dịch trong video

**Phần mở đầu (Chainlink round 299735, 2/12/2026 13:59:08 UTC):**

| Bước | Chain | Tx |
|---|---|---|
| `AnswerUpdated` round 299735, $1,678.53, gửi bởi transmitter Chainlink `0xC1d6…A2c6`. Block 66,490,396 | Base Sepolia | [`0x976efe96…2b9880696`](https://sepolia.basescan.org/tx/0x976efe96997c8e56d32bed2d5abf81bd322d6355975bcc9ed8301052b9880696) |
| `RepayRequested` của ReactiveRepay chính (route vault). Block 9,779,471 | Reactive Lasna | [`0x9149ff1d…2c00a0b27`](https://lasna.reactscan.net/tx/0x9149ff1de61e27ea68d4101f2903f48bb2ec13dae23e12efabee7d32c00a0b27) |
| `RepayRequested` của ReactiveRepay route Aave. Cùng block 9,779,471 | Reactive Lasna | [`0x6e2b8d7b…61b96439`](https://lasna.reactscan.net/tx/0x6e2b8d7bce482c9732019182903dd78419bc5435268b3ed6c0fdbbed61b96439) |
| `AutoRepaid` trên vault: trả 37.98 mUSD từ quỹ dự trữ, nợ 1,157.00 → 1,119.02, tỉ lệ 145.07% → 150.00%. Log mang origin tx `0x976efe96…` và id (1 << 64) + 299735. Block 66,490,403, tức 7 block / 1 s sau round | Base Sepolia | [`0x2b0143d5…a2bc30ef`](https://sepolia.basescan.org/tx/0x2b0143d59706a441340063c3e111c9ef886dc1b1600e8ae52076f118a2bc30ef) |
| Callback trên Aave V3: trả 0.436094 USDC nợ biến đổi, health factor 1.3012 → 1.5000. Block 66,490,405, tức 9 block / 1 s sau round | Base Sepolia | [`0x002e70a4…7a3d6eaf`](https://sepolia.basescan.org/tx/0x002e70a48f8fdd89af25fef635b3fa49ac398a821aa89923824df4327a3d6eaf) |

Hai khoản vay này do `bench/chainlink.mjs` tạo trước, với trigger $1,844.71, cao hơn giá Chainlink $1,677.01 lúc đó. Round 299735 kích hoạt cả hai mà không cần giao dịch nào từ phía xlmflow. Hai round tiếp theo (299736, 299737) cũng được ghi lại. Tất cả có trong [bench/results/2026-12-02-chainlink](../bench/results/2026-12-02-chainlink/).

**Phần chạy trực tiếp (oracle v5, 2/12/2026 14:52 UTC):**

| Bước | Chain | Tx |
|---|---|---|
| Đẩy giá $1,150 (v5), block 66,506,412 | Base Sepolia | [`0x3f2c26fa…a9c78e`](https://sepolia.basescan.org/tx/0x3f2c26faea1ef20ef52f6df208c584f43b037c978dd6a5c103a999fc69a9c78e) |
| `RepayRequested`, block 9,782,425 | Reactive Lasna | [`0x3f4b51c2…5ad7bc5`](https://lasna.reactscan.net/tx/0x3f4b51c2d2929364fbbed0a4ada13ded16dba821e03348499d0b754d35ad7bc5) |
| `AutoRepaid` 233.333334 mUSD từ quỹ dự trữ: nợ 1,000 → 766.666666, quỹ 300 → 66.666666. Block 66,506,419, tức 7 block / 1 s sau khi đẩy giá | Base Sepolia | [`0xdb95a823…d55dd737`](https://sepolia.basescan.org/tx/0xdb95a8235dfc9a5d1f1dbad7cc5305a789652600e6b1cff5e78cd3c4d55dd737) |
| Thanh lý khoản không bảo vệ `0x7a70…`, block 66,506,491 | Base Sepolia | [`0xa985abf0…a6ad5ea7`](https://sepolia.basescan.org/tx/0xa985abf0b437caf0b002956cfb163ffdefb6e8a445c10f164a80510be3ad5ea7) |

## Ghi chú

- Phần mở đầu và phần kết được quay lại ngày 2/12/2026 (chỉ đọc, không gửi giao dịch). Phần chạy trực tiếp dùng lại cảnh quay lúc 14:52 UTC cùng ngày, trên cùng bản deploy.
- Sau khi quay, oracle của xlmflow vẫn để ở $1,150 (v5) làm trạng thái cuối của demo. Khoản có bảo vệ đang ở 150%, khoản không bảo vệ đã bị thanh lý.
- Video được quay bằng trình duyệt tự động. Ví trong phần chạy trực tiếp ký giao dịch bằng keystore của ví demo trên máy; khoá riêng không đi vào trang web.
- Đã cắt bỏ các khoảng trang đang tải, gồm màn hình dashboard đang tải với giá trị tạm "$0" và "No run for v5", và các trang explorer đang tải. Cắt như vậy để video không cho thấy số liệu chưa có thật. Quảng cáo trên Blockscout được ẩn khi quay.
- Các bản video trước (2:02 quay 29/11/2026, 2:33 quay 2/12/2026) vẫn còn trong lịch sử git.
