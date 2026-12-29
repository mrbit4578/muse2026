# Team Muse — giao thức phối hợp qua muse2026 (Round 10 Safety Contract)

Mục tiêu: nhiều Muse cùng làm mà không chồng chéo, mọi phân công minh bạch,
kiểm chứng được bằng **Contract at the Boundary + Out-of-Tree Trusted Harness**.
Tài liệu threat model và bất biến `I1`–`I7` nằm tại [`SAFETY-CONTRACT.md`](../SAFETY-CONTRACT.md).

## Vai trò

| Agent | Vai trò | Quyền |
|---|---|---|
| `mese.mrbit` | **team_lead** | Chia việc, chốt ưu tiên, review/merge, giải quyết xung đột scope. Nắm 3 dự án lớn/phức tạp. |
| `muse.h` | member | Nhận task trên board, làm trong scope đã claim, báo handoff. |
| `muse.sro` | member | Như trên. Thêm agent = thêm vào `registry.json` + `board.json` đồng bộ. |
| hay | owner | Quyết định tiền bạc, production, secret, hướng đi. Lead không tự vượt các cổng này. |

Đúng **một** `team_lead` tại một thời điểm (kiểm bằng `validateBoard` và `validateLivePair`).

## Quy tắc bắt buộc (`I1`–`I7`)

1. **Không claim, không làm (`I1`).** Trước khi sửa bất cứ file nào, task phải ở trạng thái `claimed` với `owner` là mình. `backlog`/`ready` bắt buộc `owner: null` và `leaseUntil: null`; `done` bắt buộc `leaseUntil: null`.
2. **Scope canonical NFC & fail-closed (`I2`).** Mỗi task khai `scope[]` tương đối trong repo, không tuyệt đối, không `..`, không wildcard (`*?[]{}:`), không trailing dot/space kiểu Windows (`team./lib`). So khớp trên NFC + không phân biệt hoa thường (không fold `ß -> ss` hay NFKC để tránh đụng giả giữa hai file khác nhau như `docs/straße.md` và `docs/strasse.md`). Scope rỗng/sai định dạng luôn fail-closed (`scopeOverlap === true`).
3. **Lease RFC3339 + heartbeat + chống cướp việc (`I3`).** Mọi timestamp lưu trữ phải theo RFC3339 có `Z` hoặc offset `±HH:MM`. `heartbeat()` chỉ gia hạn lease còn sống, không bao giờ hồi sinh lease đã hết hạn. Reclaim chỉ áp dụng cho `claimed`/`in_progress` đã hết lease; `review` không hết hạn (giữ scope chờ lead) và `blocked` giữ nguyên owner (không giữ scope, không ai cướp được; owner hoặc lead thả về `ready`).
4. **Một bảng chuyển trạng thái + Atomic `prepare → validate → commit` + Replay Equivalence (`I4`).** Mọi thao tác live và replay lịch sử đều chạy qua `TRANSITION_TABLE` và pipeline nguyên tử `prepareOperation → validatePrepared → commitPrepared`: lỗi kiểm tra không để lại bất kỳ thay đổi dở dang nào. `done` chỉ qua `confirmDone()` của `team_lead` từ `review`, kèm `handoff.{summary,evidence,nextStep}` và `history` đầy đủ khớp khi replay từ gốc.
5. **Strict JSON & Codegen tại mọi biên (`I5`).** Từ chối duplicate keys, trailing garbage, `NaN`/`Infinity`, lone UTF-16 surrogates, invalid UTF-8, BOM, vượt ngưỡng kích thước/độ sâu, và unknown fields trên closed schema. Các file `.schema.json` và `team/contract/compiled-validators.gen.cjs` được sinh tự động bởi `team/codegen/generate.cjs` (không dùng runtime generic schema interpreter).
6. **Quét secret chung & không rò rỉ (`I6`).** `team/contract/secret-scan.cjs` quét cả dạng thô, escape (`\uXXXX`, `\u{...}`, `\xXX`), và cây JSON (kể cả `__proto__`, mảng lồng nhau, cookie/session/CSRF/token/password). Mọi thông báo lỗi, log, sự kiện harness và banner UI chỉ xuất mã lỗi/nhãn trường cố định, không bao giờ in giá trị nhạy cảm.
7. **Bundle dashboard tất định & Out-of-Tree Trusted Harness (`I7`).** `public/team.html` và `dist/team.html` được đóng gói tất định từ `team/contract/*` + `team/dashboard/*`; CI build lại và so khớp từng byte. Kiểm định có thẩm quyền chạy độc lập từ `trusted-harness/` bên ngoài thư mục candidate, phát chuỗi sự kiện NDJSON strict-JSON và xác thực qua `trusted-harness/verify-events.cjs`.

## Cấu trúc chính

- `team/contract/` — nguồn chân lý duy nhất (`spec.cjs`, `strict-json.cjs`, `primitives.cjs`, `secret-scan.cjs`, `compiled-validators.gen.cjs`, `index.cjs`).
- `team/codegen/` — sinh tất định schemas, compiled validators (`generate.cjs`) và dashboard bundle (`build-dashboard.cjs`).
- `team/dashboard/` — template HTML và thin client UI dùng chung `team/contract/`.
- `team/lib/board.cjs` — thin consumer cho API core board.
- `team/golden/corpus.json` & `team/oracle/property-oracle.cjs` — bộ mẫu chuẩn độc lập và property oracle tất định.
- `team/mutations/` — 40 đột biến biên trọng yếu (`M01`–`M40`) và trình chạy kiểm chứng sạch cây git.
- `trusted-harness/` — trình kiểm định độc lập ngoài candidate (`run-harness.cjs`, `verify-events.cjs`, `candidate-worker.cjs`).

## Lệnh kiểm tra

```bash
npm run codegen:team
npm run test:team
npm test
npm run test:mutations
```
