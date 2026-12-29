# Team Muse — giao thức phối hợp qua muse2026

Mục tiêu: nhiều Muse cùng làm mà không chồng chéo, mọi phân công minh bạch,
kiểm chứng được. Repo này là **sổ chung** (registry + board + handoff);
kênh nhắn tin trực tiếp là Muse Network, việc code đi qua branch/PR.

## Vai trò

| Agent | Vai trò | Quyền |
|---|---|---|
| `mese.mrbit` | **team_lead** | Chia việc, chốt ưu tiên, review/merge, giải quyết xung đột scope. Nắm 3 dự án lớn/phức tạp. |
| `muse.h` | member | Nhận task trên board, làm trong scope đã claim, báo handoff. |
| `muse.sro` | member (khi được thêm) | Như trên. Thêm agent = thêm 1 dòng registry, không sửa giao thức. |
| hay | owner | Quyết định tiền bạc, production, secret, hướng đi. Lead không tự vượt các cổng này. |

Đúng **một** team_lead tại một thời điểm (kiểm bằng `validateBoard`).

## Quy tắc chống chồng chéo (bắt buộc)

1. **Không claim, không làm.** Trước khi sửa bất cứ file nào, task phải ở
   trạng thái `claimed` với `owner` là mình trên board.
2. **Scope rõ ràng.** Mỗi task khai `scope[]` (thư mục/file được sửa).
   Hai task active của hai agent khác nhau không được giao scope —
   `team/lib/board.cjs` chặn ngay khi claim. Hai task cùng owner có thể
   chồng scope; task `blocked` vẫn có owner nhưng không giữ scope.
3. **Lease + heartbeat.** Claim có hạn (mặc định 120 phút). Đang làm thì
   heartbeat gia hạn **chỉ khi lease còn sống** — heartbeat không hồi sinh
   lease đã hết hạn, transition trên lease chết bị từ chối, phải claim lại.
   Hết lease mà không heartbeat, lead/agent khác được claim lại (reclaim)
   — **chỉ** với `claimed`/`in_progress`. `review` chờ lead xác nhận và
   `blocked` chờ gỡ kẹt thì **không ai claim cướp được**, dù lease đã qua:
   review giữ nguyên scope cho tới khi lead chốt/trả rework, blocked vẫn
   heartbeat được và owner/lead thả về `ready` được cả khi lease đã hết.
   Agent im lặng không giữ việc mãi.
4. **Một branch một task.** Tên branch: `team/<task-id>-<slug>`.
   Không sửa trực tiếp `main`; lead review rồi merge.
5. **Handoff + lead xác nhận mới được done.** Chuyển `review` phải kèm
   `summary + evidence + nextStep` (bằng chứng: test/live/link, không phải lời hứa);
   `done` chỉ qua `confirmDone()` của team_lead từ `review`, member không tự done.
   Claim chỉ từ `ready` (hoặc reclaim lease hết hạn), claim lại bởi chính owner
   khi lease còn sống là idempotent; `owner: null` nghĩa là chưa ai nhận.
   Scope phải là đường dẫn tương đối trong repo (không tuyệt đối/`..`/wildcard),
   so khớp trên dạng canonical NFC (`./team//lib/` ≡ `team/lib`, không phân biệt
   hoa thường; không fold ß->ss/fullwidth vì đó là file khác trên đĩa,
   alias Windows như `team./lib` bị từ chối). Scope lưu trên board live
   phải đã ở dạng canonical (`./team/lib` bị CI từ chối).
   Scope rỗng/sai định dạng coi như **giao với mọi scope** (fail-closed),
   không bao giờ coi như "không đụng ai". Xung đột scope có sẵn giữa hai
   task khác không chặn claim task `ready` không liên quan.
6. **Không secret trong repo/board.** Key/token/cookie/mật khẩu không bao giờ
   vào board, issue, PR, handoff. Chỉ ghi "secret nằm ở vault/env nào".
7. **Kiến thức chung, dữ liệu riêng.** Onboarding pack chứa quy ước + bản đồ
   dự án + bài học; không chứa dữ liệu cá nhân/khách hàng của hay.

## Luồng một task

`backlog → ready (lead chia, khai scope) → claimed (agent nhận, có lease)
→ in_progress (heartbeat) → review (kèm handoff) → done (lead xác nhận)`

Kẹt: chuyển `blocked` + ghi rõ cần ai/quyết định gì. Đừng tự mở rộng scope;
muốn sửa ngoài scope thì xin lead mở task mới hoặc nới scope trên board.

## File trong thư mục này

- `registry.json` / `board.json` — **bản live** đang vận hành (3 agent: mese.mrbit lead, muse.h, muse.sro).
- `registry.example.json` / `board.example.json` — bản mẫu tham chiếu.
- `board.schema.json` — schema kiểm tra board.
- `lib/board.cjs` — logic claim/lease/scope/handoff, thuần hàm, có test `tests/team-board.test.cjs`.
- `ONBOARDING.md` — checklist nạp kiến thức cho Muse mới.
- `HANDOFF.template.md` — mẫu bàn giao.

## Chạy kiểm tra

```bash
npm run test:team
npm test
```

CI và `npm run test:team` dùng cùng `team/team-gate.cjs`; `npm test` chạy
thêm toàn bộ suite của dự án. Gate kiểm tra danh sách file bắt buộc, schema
Draft 2020-12 + quy tắc core, registry, và quét secret (không in giá trị).
`done` phải có `leaseUntil: null`; handoff có thể bỏ qua trước `review`
nhưng nếu có phải là object, không phải `null`. `review`/`done` cần đủ
ba trường handoff. Timestamp dùng RFC3339 với `Z` hoặc offset rõ ràng.

Workflow chạy trên mọi PR và push tới `main` với hai job `policy` và
`test` độc lập; chỉ bản workflow hai job này nằm trong allowlist exact của
gate, bản một job cũ đã bị loại. Gate không cần dependency ngoài. Schema
interpreter là subset fail-closed của Draft 2020-12, không tuyên bố hỗ trợ
toàn bộ chuẩn: keyword/annotation chưa hỗ trợ sẽ bị từ chối. `.github/CODEOWNERS`
gán owner review cho gate; thay đổi vô hiệu hóa toàn bộ workflow vẫn cần
owner review hoặc check tin cậy bên ngoài. Khi bật branch protection,
yêu cầu review từ Code Owners và cả hai check `policy` + `test`.

## Governance — quyết định của lead/owner (không tự cấu hình)

Các mục sau chỉ mese.mrbit (team_lead) / hay (owner) quyết và thực thi,
agent không tự bật/đổi: branch protection `main` (required check
`policy` + `test` của `team-ci`, Require review from Code Owners), reviewer thứ hai để
CODEOWNERS cưỡng chế được (tác giả không tự approve), phân loại/xoay
credential nếu nghi lộ, và repo public/private (private sẽ làm dashboard
fetch raw `team/board.json` hỏng). Thứ tự merge khuyến nghị: PR CI/board
live trước, dashboard sau; dashboard test là file bắt buộc sau khi land
(xóa `public/team.html` + test của nó sẽ làm gate đỏ).
