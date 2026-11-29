# Video demo (2:02)

File: [`media/xlmflow-demo.mp4`](../media/xlmflow-demo.mp4). Quay ngày 29/11/2026 trên bản deploy testnet hiện tại. Mọi giao dịch trong video là giao dịch thật trên Base Sepolia và Reactive Lasna. Chữ trên màn hình bằng tiếng Anh cho ban giám khảo.

## Các cảnh

| Thời gian | Màn hình | Chữ trên màn hình |
|---|---|---|
| 0:00 | Màn hình tiêu đề | "xlmflow · cross-chain Loan Margin flow · Reactive Omni Buildathon · Every Second Counts" |
| 0:04 | Trang chủ, cuộn xuống | "When the collateral price crashes, xlmflow repays part of the loan from the borrower's own reserve, before anyone can liquidate it." |
| 0:26 | Overview, thẻ "Same crash, two loans" | "Two identical loans: 1 mCOL against 1,000 mUSD each, priced by Chainlink ETH/USD. Only one turned protection on." |
| 0:35 | Protection, thẻ Triggers "In sync" | "Each borrower sets their own trigger. ReactiveRepay on Lasna mirrors it from the vault's RouteUpdated event: no redeploy." |
| 0:42 | Kết nối ví, Push price → $1,150 | "A wallet connects and pushes a crash: $1,652 → $1,150, −30% in one update." |
| 0:55 | Overview: khoản có bảo vệ về 150%, khoản kia "Liquidatable now" | "…and the protected loan is repaid from its reserve back to 150% within seconds. The unprotected one is still at 115%." |
| 1:03 | Activity, Open loans → bấm Liquidate | "Under 120% anyone can liquidate: repay the debt, take the collateral plus a 5% bonus." |
| 1:15 | Overview: "Liquidated at $1,150" | "Same crash, two outcomes: the protected loan keeps all its collateral; the other one lost it to a liquidator." |
| 1:26 | Execution Details v5 → các kiểm tra → thống kê độ trễ | Ba giao dịch, 10 kiểm tra, độ trễ, thống kê mọi vòng lặp |
| 1:52 | Trang Docs | "Try it with your own wallet: test tokens, your own trigger, your own crash. github.com/longbds0108/Omni-Buildathon" |

## Giao dịch trong video

- Đẩy giá $1,150 (v5): `0xc2eab594f233d6adb3213df4d096937b2557786eb0f65c7ad2d93cb2250a5cb8`
- Tự trả nợ 233.33 mUSD (callback, 4 block sau): `0x023d869b822912b9662077e90a1397546524e0933558c26ac1e22142a43f69bf`
- Thanh lý khoản không bảo vệ: `0xcf8d4019974d5e5c021b4a69ddcca8e69dbe10a06f5affdddeb22acf66fc783f`

Video được quay bằng trình duyệt tự động. Ví trong video ký giao dịch bằng keystore của ví demo trên máy; khoá riêng không đi vào trang web.
