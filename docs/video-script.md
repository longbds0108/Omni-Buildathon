# Kịch bản video: Reactive và keeper polling (dưới 3 phút)

Video thứ hai, quay theo đúng kịch bản đối chứng trong `bench/compare.mjs`. Chữ trên màn hình bằng tiếng Anh cho ban giám khảo. Mọi giao dịch là thật trên Base Sepolia và Reactive Lasna. Không dựng hay sửa số liệu: nếu lần quay cho kết quả khác (ví dụ keeper kịp trả nợ), giữ nguyên kết quả đó.

## Chuẩn bị

1. Ví oracle owner (keystore `repay-relay-user`) và ví người vay benchmark (keystore `xlmflow-bench`) có ETH Base Sepolia. ReactiveRepay còn ít nhất 0.1 lREACT (mỗi lượt đối chứng tốn khoảng 0.075).
2. Mở sẵn 4 cửa sổ: terminal ở `bench/`, dashboard `/app/` (chọn *Viewing* → loan `0x1aE8…8455`), Basescan và Reactscan.
3. Lệnh quay: `RUN_SUFFIX=-video COMPARE_REPS='[{"period":30,"phase":0.5}]' node compare.mjs`.

## Các cảnh

| Thời gian | Màn hình | Chữ trên màn hình |
|---|---|---|
| 0:00–0:10 | Tiêu đề | "xlmflow · Reactive Network vs a polling keeper · same loan, same crash" |
| 0:10–0:30 | Terminal: `reset: two identical loans`; dashboard: loan 165% | "Two identical loans: 1 mCOL against 1,000 mUSD, reserve 300, trigger $1,350. Left: protected by Reactive. Right: a keeper that polls every 30 s." |
| 0:30–0:45 | Bảng tham số trong `summary.md` cũ (Fixed in advance) | "Fixed in advance: drop 1 to $1,350, drop 2 to $1,150 ten seconds later. A liquidator strikes right after drop 2." |
| 0:45–1:05 | Terminal: dòng `drop 1`; dashboard: run mới chuyển sang *Debt repaid*, đồng hồ về 150% | "Drop 1: Reactive repays within about 2 seconds, back to 150%. The keeper is still waiting for its next poll." |
| 1:05–1:25 | Terminal: dòng `drop 2` và `liquidator: … keeper arm → liquidation transaction succeeded` | "Drop 2: the keeper loan is at 115%, under the 120% line, and gets liquidated. The Reactive loan is at 127.8%: nothing to take." |
| 1:25–1:50 | Basescan: tx `AutoRepaid` của vault production (mở tab Logs: borrower, originTxHash, oracleVersion, amount) | "The callback on Base Sepolia: AutoRepaid, joined to the price update by its tx hash and oracle version." |
| 1:50–2:05 | Reactscan: tx `RepayRequested` cùng origin tx hash | "The decision on Reactive Lasna, carrying the same origin tx hash." |
| 2:05–2:25 | Basescan: tx `Liquidated` của vault keeper; dashboard Overview của loan Reactive (debt 766.67, 150%) | "Final state: Reactive loan open at 150%, debt 766.67. Keeper loan closed by liquidation." |
| 2:25–2:45 | `bench/results/…-loops/summary.md`: bảng p50/p95 | "20-run benchmark: p50 6 blocks / 1 s, p95 7.1 blocks / 2 s, 0 timeouts. Raw data and every hash in the repo." |
| 2:45–2:55 | README, mục *Verify it in two minutes* | "Faster keepers (12 s, 2 s) also saved the loan in our runs. Reactive needed no polling interval at all. github.com/longbds0108/Omni-Buildathon" |

## Sau khi quay

- Cắt dưới 3:00, tải lên YouTube (Unlisted) và dán link vào DoraHacks.
- Thêm tx của lần quay vào README nếu khác các lượt đã công bố (`bench/results/<date>-compare-video/`).
