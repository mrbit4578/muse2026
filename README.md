# ⚡ API Muse 2026

> **OpenAI-Compatible Gateway & Auto Token Extractor for Muse AI**
> Cổng API chuẩn OpenAI cho Muse AI: tự đăng nhập và bóc tách token, bảng điều khiển Web (Vercel Serverless), Chrome Extension + Tampermonkey, bộ kết nối Android/PWA, Drama Studio và backend Python Muse2API đóng gói kèm.

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/mrbit4578/muse-api-2026)
![Node.js](https://img.shields.io/badge/Node.js-v20%2B-green.svg)
![License](https://img.shields.io/badge/License-MIT-blue.svg)
![OpenAI](https://img.shields.io/badge/OpenAI-Compatible-orange.svg)
![Vercel](https://img.shields.io/badge/Vercel-Serverless-black.svg)

---

## 🔀 Repo hợp nhất (2026-12-05)

Repo này là kết quả gộp hai repo API Muse 2026 trên cùng một cây mã nguồn:

| | Repo | Vai trò | Commit (trước khi gộp) |
| :--- | :--- | :--- | :--- |
| **Base (giữ lại)** | `mrbit4578/muse-api-2026` | Bản mới hơn, được phát triển tiếp | 16 commit, 26/10/2026 |
| **Source (đã gộp vào)** | `mrbit4578/api-muse-2026` | Bản cũ hơn, cung cấp phần Docker/backend | 6 commit, 25/10/2026 |

Nguyên tắc gộp: base là bản mới, mọi tính năng còn giá trị của bản cũ được đối chiếu từng file rồi port vào; phần trùng lặp hoặc đã bị thay thế có chủ đích thì bỏ. Bảng đối chiếu chi tiết nằm ở mục [Nhật ký hợp nhất](#-nhật-ký-hợp-nhất). Repo nguồn **không bị xóa hay archive**, chỉ ngừng phát triển.

---

## 🌟 Tính năng nổi bật

1. **Auto Login & Trích xuất API Muse**
   - Nhập Email/Mật khẩu hoặc OTP tài khoản Muse, hệ thống tự authenticate và bóc tách bộ token (`hatch_sess`, `hatch_gw`, `hatch_vml`, `hatch_native_auth_device`).
   - Cấp API Key chuẩn `sk-muse-...` dùng được ở mọi client OpenAI-compatible.
   - Hỗ trợ dán trực tiếp cookie string/JSON (`/api/auth/extract-session`) khi không muốn đăng nhập.
2. **Cổng API chuẩn OpenAI & Ma trận giải mã Stanford CS229**
   - `POST /v1/chat/completions`: hỗ trợ **Streaming SSE** và non-streaming.
   - Đầy đủ $T \in [0.1, 2.0]$, Top-$p \in [0.05, 1.0]$ và 3 preset: `deterministic` ($T=0.1, P=0.1$), `balanced` ($T=0.7, P=0.9$), `creative` ($T=1.1, P=0.95$).
   - **BPE subword token estimation** cho tiếng Việt có dấu và cú pháp code.
   - **Sliding-window context pruning** giữ System Prompt + tối đa 20 lượt gần nhất, chặn quá tải KV-cache $O(T^2)$.
   - **5 AI Persona**: `muse-coder`, `muse-analyst`, `muse-assistant`, `muse-creative`, `muse-researcher`.
   - `POST /v1/images/generations`, `POST /v1/videos` + `GET /v1/videos/{task_id}`, `GET /v1/models`.
   - Tương thích NextChat, LobeChat, Cherry Studio, TypingMind, Cursor, OpenAI Python/Node SDK.
3. **Giữ phiên 48h & đánh thức Cloud VM**
   - Tự gọi `/api/session` và `/api/hatch/vm/wake` để gia hạn `hatch_vml` (+48h), `hatch_sess` (+30d) và giữ Cloud Workspace VM ở trạng thái `RUNNING`.
   - Cron qua `GET /api/auth/keepalive` (kèm key) để chạy định kỳ trên Vercel Cron hoặc bất kỳ scheduler nào.
4. **Email ảo & bắt OTP tự động (Mail.tm)**
   - Sinh email tạm 1 click, tự lắng nghe hộp thư và trích xuất mã OTP Muse.
5. **Đồng bộ cookie đa nền tảng**
   - Tampermonkey UserScript (`/muse_cookie_importer.user.js`) hiện nút nổi trên `muse.ai` để đẩy token về Gateway.
   - Chrome Extension MV3 trong `extension/`, quét cookie 1 click.
   - Bộ kết nối Android: QR realtime, bookmarklet 1 chạm, hỗ trợ Kiwi Browser, có PWA manifest.
6. **Account Pool & giám sát phiên**
   - Thêm/xóa/đổi key nhiều tài khoản, kiểm tra live từng tài khoản hoặc toàn bộ pool.
   - Đồng hồ context (số token, số lượt) và cảnh báo sức khỏe phiên ngay trên dashboard.
7. **Vietnamese Drama Muse Studio Pro**
   - Sinh kịch bản 3 hồi, 20+ prompt IVS, phụ đề SRT chuẩn millisecond (**tự động xuống dòng nhiều dòng**), storyboard keyframes, xuất video kèm giọng lồng tiếng AI.
   - Hình ảnh/video điện ảnh **photorealistic** qua Muse Image/Video API (không còn SVG cartoon).
8. **Backend Python Muse2API (tùy chọn, đóng gói kèm)**
   - FastAPI + Chromium headless trong `backends/python-muse2api/`, có admin panel riêng, phù hợp self-host VPS/Docker khi không dùng Vercel.
9. **Dashboard Web trên Vercel**
   - `vercel.json` tối ưu Serverless + CORS, giao diện Dark Glassmorphism responsive, song ngữ Việt/Anh, AI Playground chat và sinh ảnh ngay trên trình duyệt.

---

## 📂 Cấu trúc thư mục

```text
muse-api-2026/
├── api/                             # Vercel Serverless Functions
│   ├── index.js                     # Entrypoint serverless (rewrite mọi request)
│   ├── auth/
│   │   ├── login.js                 # Đăng nhập Muse & tạo API Key
│   │   ├── extract-session.js       # Bóc tách cookie string/json
│   │   ├── keepalive.js             # Gia hạn phiên 48h + đánh thức VM
│   │   ├── mailtm-otp.js            # Email ảo Mail.tm & đọc OTP
│   │   └── status.js                # Trạng thái tài khoản & quota
│   ├── v1/
│   │   ├── chat/completions.js      # OpenAI Chat Completions (stream & non-stream)
│   │   ├── images/generations.js    # OpenAI Image Generations
│   │   ├── videos.js                # OpenAI Video API (tạo task & poll)
│   │   └── models.js                # Models list + persona metadata
│   ├── drama/generate.js            # Sinh kịch bản/phân cảnh Drama
│   ├── drama/image.js               # Proxy ảnh điện ảnh (307 sang CDN khi timeout)
│   ├── accounts.js                  # Account Pool (thêm/xóa/đổi key)
│   └── proxy-check.js               # IP outbound & độ trễ
├── public/                          # Dashboard web (nguồn của dist/)
│   ├── index.html                   # Dashboard, AI Playground, Android, Drama Studio
│   ├── app.js                       # Logic UI, SSE reader, video composer
│   ├── style.css                    # Glassmorphism dark theme
│   ├── manifest.json                # PWA manifest
│   ├── muse_cookie_importer.user.js # Tampermonkey script
│   └── icons/                       # Icon PWA
├── dist/                            # Bản build tĩnh của public/ (npm run build)
├── extension/                       # Chrome Extension MV3
├── plugins/vietnamese-drama-muse/   # Skills, CLI generator, studio viewer, export
├── backends/python-muse2api/        # Backend Python FastAPI (self-host)
│   ├── Dockerfile                   # Image production
│   ├── docker-compose.yml           # Compose production
│   ├── Dockerfile.local             # Image dev (uvicorn --reload)
│   ├── docker-compose.local.yml     # Compose dev (mount source)
│   └── ...
├── tests/kaizen_verification.test.js
├── vercel.json                      # Cấu hình Vercel
├── server.js                        # Server Node thuần cho local
└── package.json
```

> Các file `background.js`, `popup.html`, `popup.js`, `popup.css`, `manifest.json`, `icons/`, `license.js` ở thư mục gốc là bộ extension bản cũ, được giữ để tương thích với người đang load trực tiếp repo root làm unpacked extension. Bản chính thức nằm trong `extension/`; nhóm file này đã được `.vercelignore` loại khỏi bản deploy.

---

## 🚀 Triển khai trên Vercel

### Cách 1: 1-Click qua Dashboard (khuyên dùng)
1. Đăng nhập [Vercel](https://vercel.com) bằng tài khoản GitHub.
2. **Add New** > **Project** > chọn repository `mrbit4578/muse-api-2026`.
3. Giữ cấu hình mặc định (Root Directory `./`, Framework Preset: `Other`).
4. Bấm **Deploy** — sau khoảng 1 phút sẽ có link dạng `https://api-muse-2026.vercel.app`.

### Cách 2: Vercel CLI
```bash
npm install -g vercel
vercel login
vercel --prod
```

`vercel.json` gom toàn bộ request vào một hàm Node (`server.js`, `@vercel/node`, `includeFiles` cho `public/` và `dist/`), nhờ đó mọi route `/api/*` và `/v1/*` dùng chung một bundle. `.vercelignore` loại `backends/`, `extension/`, `plugins/`, `tests/` và bộ extension cũ ở root khỏi bundle.

---

## 💻 Chạy local

```bash
npm start          # node server.js, mặc định http://localhost:3000
npm test           # chạy bộ kiểm thử Kaizen
npm run build      # copy public/ -> dist/
```

- Dashboard: `http://localhost:3000`
- OpenAI API base: `http://localhost:3000/v1`
- Biến môi trường tùy chọn: xem `.env.example` (`PORT`, `ADMIN_SECRET`, cookie mặc định...).

---

## 🐳 Docker cho backend Python (self-host)

Chạy trong `backends/python-muse2api/`. Có hai bộ file, chọn theo mục đích:

**Production** — code đóng vào image, tự khởi động lại:
```bash
cp .env.example .env        # đặt MUSE2API_KEY
docker compose up -d --build
# Admin: http://<IP>:18610/admin?key=<MUSE2API_KEY>
```

**Dev** — mount source, `uvicorn --reload`:
```bash
docker compose -f docker-compose.local.yml up -d
```

Cả hai đều dùng chung `requirements.txt`; chỉ khác Dockerfile và cách mount. Chi tiết systemd/Nginx xem `backends/python-muse2api/README.md`.

---

## 🔌 Tích hợp client AI

| Client | Base URL | API Key |
| :--- | :--- | :--- |
| NextChat | `https://your-domain.vercel.app/v1` | `sk-muse-...` |
| LobeChat (provider OpenAI) | `https://your-domain.vercel.app/v1` | `sk-muse-...` |
| Cherry Studio / TypingMind / Cursor | `https://your-domain.vercel.app/v1` | `sk-muse-...` |

```bash
curl https://your-domain.vercel.app/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer sk-muse-your-api-key" \
  -d '{
    "model": "muse-spark-1.1",
    "messages": [{"role": "user", "content": "Xin chào Muse AI!"}],
    "stream": true
  }'
```

---

## 🧩 Extension, Tampermonkey & Android

- **Chrome/Edge**: `chrome://extensions` > bật *Developer mode* > *Load unpacked* > chọn `extension/`; mở `https://muse.ai`, đăng nhập, bấm **⚡ Auto Lấy API Muse**.
- **Tampermonkey**: cài `public/muse_cookie_importer.user.js`, nút nổi hiện trên `muse.ai` để đẩy cookie về Gateway.
- **Android**: trong dashboard mở tab kết nối Android — quét QR, dùng bookmarklet 1 chạm hoặc Kiwi Browser; có thể *Add to Home Screen* như PWA.

---

## 🧪 Kiểm thử

```bash
npm test
```

Bộ `tests/kaizen_verification.test.js` kiểm tra các handler serverless bằng req/res giả lập: models list, chat completions (stream/non-stream, preset giải mã), image/video API, auth, account pool và các guard đầu vào.

---

## 📋 Nhật ký hợp nhất

| Hạng mục | Nguồn | Quyết định |
| :--- | :--- | :--- |
| Toàn bộ `api/`, `public/`, `extension/`, `server.js`, `vercel.json` | A (`muse-api-2026`) | **Giữ A** — superset: nhiều handler, CS229, persona, Android, account pool, keepalive, storyboard, phụ đề nhiều dòng |
| `api/drama/image.js` (SVG mockup + `drawProceduralScene`) | B | **Bỏ** — A đã thay bằng ảnh AI photorealistic + fallback 307 sang CDN (commit `41ac8ba`) |
| `Dockerfile`, `docker-compose.yml`, `requirements.txt` | B | **Port** — khôi phục tên chuẩn cho deploy; A từng đổi thành `.local` và làm hỏng `COPY requirements.txt` |
| `Dockerfile.local`, `docker-compose.local.yml` | A | **Giữ, sửa** — chuyển thành bộ dev thật (mount source + reload), không còn trùng vai trò bản deploy |
| `version.json` backend | A và B | **Không đổi** — hai bên giống nhau (1.6.3), không lệch phiên bản |
| `dist/` | A | **Build lại** từ `public/` bằng `npm run build` |
| `README.md` | A | **Viết lại** cho repo hợp nhất (tài liệu này) |

---

## 🛠️ Audit gốc (Kaizen)

| Hạng mục | Trước | Sau |
| :--- | :--- | :--- |
| Bẫy anti-debug | `setInterval` chạy `debugger;` mỗi 25s | Đã xóa |
| Khóa license cứng | Gọi `ver.thangdgm.io.vn` | Mở khóa vĩnh viễn |
| Obfuscation | Giải mã XOR `_s(...)` | Code sạch |
| Giao diện | Chỉ extension cục bộ | Web App + Vercel Serverless |
| Tính năng Muse | Chưa có | Auto Login, Token Extractor, OpenAI Gateway |

---

## 📄 Bản quyền & Tác giả

Phát triển và tối ưu bởi **Mr.Bit25**.
Mã nguồn mở theo giấy phép [MIT](LICENSE).
