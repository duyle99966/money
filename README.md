# Sổ chung — Bản nâng cấp Rust WASM · 60fps · Full Security (`Money-Rust`)

> **Thư mục này là bản sao độc lập.** Toàn bộ mã nguồn gốc tại `D:\Money` được giữ nguyên vẹn 100%, không chỉnh sửa bất kỳ byte nào.

---

## 0. Cấu trúc thư mục (`frontend/` + `backend/` + `tests/`) & Cách mở Web

```text
Money-Rust/
├── MO_WEB.bat                              # Khởi chạy 1 chạm trên Windows
├── README.md                               # Tài liệu kiến trúc & hướng dẫn
├── frontend/                               # Toàn bộ giao diện tĩnh (deploy lên hosting/Pages)
│   ├── index.html                          # Trang vào chính (Strict CSP zero 'unsafe-inline' + Firebase SRI + Auth, ?v=25)
│   ├── _headers                            # HTTP security headers cho hosting tĩnh (CSP, frame-ancestors 'none', COOP, nosniff)
│   ├── CNAME                               # Tên miền tĩnh
│   ├── css/
│   │   └── m.css                           # 6 theme (--debit-soft đầy đủ), Privacy Masking toàn diện, offline font fallbacks & 60fps
│   ├── js/
│   │   ├── theme-boot.js                   # Nạp theme sớm (Zero-FOUC + anti-framing guard)
│   │   ├── firebase-init.js                # Kết nối RTDB + Firebase Auth (PBKDF2 v2 auth_salt, auth_epochs reset, queryCollection) & cô lập ?local=1
│   │   ├── security-guard.js               # WebCrypto HMAC, IDB guard mirror, chống prototype pollution & PIN PBKDF2 v2
│   │   ├── crypto-fallback.js              # Mô-đun Pure-JS Crypto dùng chung (SHA-256, HMAC, PBKDF2, Blake2b, Argon2id v1.3)
│   │   ├── rust-bridge.js                  # Cầu nối 23 hàm WASM (upsert/remove incremental) + Web Worker + dùng chung crypto-fallback.js
│   │   ├── crypto-worker.js                # Worker chạy PBKDF2 / Argon2id (WASM & dùng chung crypto-fallback.js)
│   │   ├── m.js                            # Logic ứng dụng chính ('use strict' IIFE)
│   │   └── selftest-boot.js                # Nạp __selftest__/selftest.js khi bật ?selftest=1
│   └── wasm/
│       ├── money_core.wasm                 # Binary WASM đang chạy live
│       └── manifest.json                   # Trạng thái compiled: true
├── backend/                                # Lõi tính toán Rust, máy chủ cục bộ & Firebase rules
│   ├── rust-core/                          # Lõi Rust safe (#![deny(unsafe_code)] ở crate root, #![forbid(unsafe_code)] ở 5 module nghiệp vụ/crypto)
│   │   ├── Cargo.toml
│   │   └── src/ (lib.rs, ffi.rs, crypto.rs, validate.rs, ledger.rs, group_solver.rs, chat_guard.rs)
│   ├── server/
│   │   └── start-web.mjs                   # Máy chủ HTTP cục bộ (CSP, COOP, ETag/304, /api/health, rate limit, ?selftest=1 guard)
│   ├── firebase/
│   │   └── database.rules.json             # Firebase RTDB Security Rules gắn firebase/auth + auth_uids/$auid
│   └── scripts/
│       ├── run-tests.mjs                   # Bộ chạy hợp nhất cả 4 test suite
│       ├── build-wasm-portable.mjs         # Trình biên dịch WASM 1.0 thuần Node (khi cargo bị App Control chặn)
│       ├── build-wasm.ps1                  # Build WASM (cargo -> portable fallback) + chạy test trên Windows
│       └── build-wasm.sh                   # Build WASM + chạy test trên Linux/macOS
└── tests/                                  # Bộ kiểm thử tự động độc lập
    ├── selftest.js                         # 44 bài test gốc (Node & trình duyệt)
    ├── selftest-v9.js                      # 6 bài test CSP, prototype pollution, 60fps & O(N+M)
    ├── selftest-v10-50tasks.js             # 13 bài test V10/V11 (Rust, Bidi, PIN, Monorepo, Mobile/Friends)
    └── selftest-v11-4of4.js                # 15 bài test 4/4 OKI + B1-B5 + UI Audit Hardening (WASM live, zero inline/missing CSS vars, PIN PBKDF2 v2, Auth-Epoch, A11y)
```

- **KHÔNG mở trực tiếp `frontend/index.html` bằng cách nhấp đúp (`file://`)**: Trình duyệt (Chrome/Edge/Safari) chặn `<script type="module">`, `Web Worker` và `WebAssembly` trên giao thức `file://` vì chính sách bảo mật CORS (kể cả bản gốc `D:\Money` cũng không chạy được Firebase module qua `file://`).
- **Cách mở đúng (1 chạm trên Windows)**:
  1. Nhấp đúp file **`MO_WEB.bat`** ngay trong thư mục `Money-Rust` (hoặc chạy `node backend/server/start-web.mjs`).
  2. Máy chủ cục bộ bảo mật sẽ tự khởi động tại `http://127.0.0.1:4173/` và tự mở trình duyệt cho bạn.
  3. Khi triển khai thật lên hosting tĩnh / GitHub Pages (`moneysmart.io.vn`), HTTPS chạy trực tiếp mà không cần `MO_WEB.bat`.
- **Chế độ kiểm thử không đụng dữ liệu thật**:
  - `http://127.0.0.1:4173/?local=1` (dùng bộ nhớ tạm trình duyệt)
  - `http://127.0.0.1:4173/?local=1&selftest=1` (chạy 44/44 bài tự kiểm tra ngay trên trình duyệt)

---

## 1. Những điều NÊN làm & ĐÃ thực hiện

### A. Kết hợp Rust (WebAssembly) + Web Worker cho 60fps & tính toán nguyên VND
- **Lõi Rust (`rust-core/`)**:
  - `src/crypto.rs`: Cài đặt pure-Rust (`#![forbid(unsafe_code)]`) gồm **Argon2id v1.3 (RFC 9106)**, **PBKDF2-HMAC-SHA256** (streaming `Sha256State` zero heap alloc), **HMAC-SHA256**, **SHA-256 (FIPS 180-4)**, so sánh **constant-time (`ct_eq` + `black_box`)**, tương thích ngược 100% với hash cũ (`SHA-256('sochung|' + pw)` và `pbkdf2-sha256$`).
  - `src/validate.rs`: Phân tích tiền nguyên VND chống tràn số (`parse_money_vnd`), gấp dấu tiếng Việt không dùng regex (`fold_vietnamese`), chống CSV Formula Injection (`csv_text`), chặn key độc hại (`is_safe_firebase_key` không phân biệt hoa/thường cho `__proto__`, `constructor`, `prototype`, `toString`, `valueOf`, `hasOwnProperty`).
  - `src/ledger.rs`: Chia đôi nguyên bất biến (`split_pair`), đọc số tiền bằng chữ (`doc_so_tien_vnd`), bộ chỉ mục tìm/lọc/sắp xếp giao dịch trong bộ nhớ Rust (`LedgerEngine`), và kiểm toán toàn vẹn dữ liệu **`O(N + M)`** thay vì vòng lặp lồng `O(N × M)`.
  - `src/ffi.rs`: Giao tiếp WASM tuyến tính gọn nhẹ (`wasm32-unknown-unknown`, exact-size `Box` allocator), `#[deny(unsafe_code)]` ở crate root & `#[forbid(unsafe_code)]` ở cả 5 module nghiệp vụ/crypto, xuất đủ **23 hàm FFI** (bao gồm `wasm_upsert_txn` & `wasm_remove_txn` cập nhật từng dòng `O(1)` không serialize lại toàn bảng).
- **Web Worker (`js/crypto-worker.js`) + Bridge (`js/rust-bridge.js`)**:
  - Đẩy cả 3 định dạng mật khẩu (`Argon2id`, `PBKDF2`, legacy SHA-256) sang luồng nền Worker + Rust WASM để giữ khung hình 60fps.
  - Đã biên dịch sẵn `frontend/wasm/money_core.wasm` (`manifest.json` `"compiled": true`) chạy live trên cả Trình duyệt và Node; đồng thời tích hợp **Pure-JS Argon2id v1.3 fallback** giúp xác thực không bao giờ bị khóa tài khoản (zero lockout asymmetry) khi WASM vắng mặt.

### B. Tối ưu giao diện 60fps không độ trễ (`m.js`, `m.css`)
1. **Loại bỏ Forced Reflow**: Thay `void el.offsetWidth` trong `triggerMainEnter()` và `selectCategoryPill()` bằng double-`requestAnimationFrame`.
2. **Render chọn lọc theo collection (`_colAffectsCurrentRoute`)**: Khi nhận snapshot mới từ Firebase (`messages`, `activity`, `savings`, `budgets`...), chỉ cập nhật badge/chat hoặc chỉ vẽ lại `#main` khi collection đó thực sự ảnh hưởng tới trang đang mở.
3. **Cache `Intl.DateTimeFormat`**: Khởi tạo một lần cho `fmtDate` và `fmtDT` thay vì tạo lại formatter trên từng dòng bảng.
4. **Progressive Chunk Rendering cho bảng lớn (`txnTable`)**: Với danh sách > 80 giao dịch, vẽ ngay 60 dòng đầu trong <4ms rồi nạp phần còn lại qua `requestAnimationFrame` + `<template>`.
5. **Tối ưu `m.css` GPU-composited**: Gỡ bỏ lớp `body::before` dùng SVG `feTurbulence` toàn màn hình gây repaint liên tục khi cuộn; bỏ `backdrop-filter` trên sticky `thead th`; thêm `content-visibility: auto; contain-intrinsic-size` cho `tr.row` và `.bubble`; gom `vBudget()` thành 1 lượt duyệt duy nhất.

### C. Cải thiện Full Bảo mật (Không mất dữ liệu khách hàng)
1. **Content Security Policy (CSP) nghiêm ngặt (`index.html`)**:
   - Tách toàn bộ inline `<script>` ra `js/theme-boot.js`, `js/firebase-init.js`, `js/selftest-boot.js`.
   - `script-src 'self' https://www.gstatic.com 'wasm-unsafe-eval'` — chặn hoàn toàn inline `<script>` / XSS thực thi mã lạ.
2. **Chữ ký HMAC-SHA256 chống giả mạo `localStorage` (`js/security-guard.js`)**:
   - Sinh `CryptoKey` HMAC-SHA256 **non-extractable** lưu trong IndexedDB (`sochung_sec_db`).
   - Ký xác thực cho `sochung.session` (`v:3`) và `sochung.login_guard` — ngăn hành vi sửa DevTools `localStorage` để mạo danh ADMIN hoặc xóa khóa brute-force.
3. **Chống Prototype Pollution & Kiểm tra Backup Import**:
   - `sanitizeForFirebase()` và `Store._localSetPath` chặn khóa `__proto__`, `constructor`, `prototype`.
   - `onImportFileSelected()` xác thực **SHA-256 checksum** của file backup v2 và chạy kiểm tra `Norm.*` từng bản ghi trước khi nạp.
4. **Mẫu Firebase RTDB Rules (`security/database.rules.json`)**: Chuẩn bị sẵn rule cho bước nâng cấp Firebase Auth về sau.

---

## 2. Những điều KHÔNG NÊN làm (và lý do)

1. **KHÔNG viết lại toàn bộ DOM/CSS sang framework Rust SPA (Leptos/Yew/Dioxus)**:
   - Sẽ phá vỡ `m.css` (6 theme màu, Tactile Luxe Press v3, mobile bottom-sheet), làm phình kích thước tải ban đầu, và hỏng tương thích `selftest.js`.
2. **KHÔNG tự động ghi đè hash mật khẩu cũ hoặc xóa/đổi cấu trúc dữ liệu Firebase RTDB**:
   - Tuyệt đối giữ nguyên schema (`txns`, `settlements`, `users`, `config/auth`, `pair_id`, quy tắc chia `ceil/floor`). Mọi nâng cấp băm mật khẩu (`PBKDF2` / `Argon2id`) đều giữ verify ngược SHA-256 cũ.
3. **KHÔNG bật `security/database.rules.json` (`auth != null`) ngay lập tức**:
   - Ứng dụng hiện tại xác thực qua `config/auth` mà chưa dùng `firebase/auth`. Nếu bật rule `auth != null` trước khi tích hợp Firebase Auth, toàn bộ người dùng sẽ không đăng nhập được.
4. **KHÔNG tự sửa mã trong `D:\Money`**: Mọi cập nhật vào bản chính do bạn tự kiểm tra và quyết định.

---

## 3. Biên dịch `rust-core` thành `wasm/money_core.wasm`

> Lưu ý trên máy hiện tại: Windows **Application Control / Smart App Control** (`os error 4551`) chặn thực thi các binary `rustc.exe` / `cargo.exe` chưa ký số (unsigned) trực tiếp trên Windows.
> Do đó bạn có thể biên dịch `wasm/money_core.wasm` bằng 1 trong 3 cách sau:
> - **Cách 1 (Khuyên dùng — GitHub Actions)**: Đã tạo sẵn `.github/workflows/build-wasm.yml`. Khi push thư mục này lên GitHub, CI Ubuntu sẽ tự chạy `cargo test`, build `frontend/wasm/money_core.wasm` và chạy `node backend/scripts/run-tests.mjs`.
> - **Cách 2 (WSL / Linux / macOS)**: Chạy `./backend/scripts/build-wasm.sh`.
> - **Cách 3 (Windows không bật Smart App Control)**: Chạy `.\backend\scripts\build-wasm.ps1`.

---

### D. Chu kỳ nâng cấp 50 tác vụ V10 (Rust + Bảo mật Console + Chat v2 + Form v2 + 6-Theme Harmony)
1. **Mở rộng Rust Core (`rust-core/src/`)**:
   - `group_solver.rs`: Giải bài toán tối giản chuyển khoản nhóm (Minimum-Cash-Flow greedy solver) giữ nguyên tổng công nợ nguyên VND.
   - `chat_guard.rs` & cập nhật `validate.rs`: Khử ký tự điều khiển / zero-width cho tin nhắn (`sanitize_chat_message`) và nhận diện hậu tố tiền tệ `vnđ`/`VNĐ`.
   - `ffi.rs`, `lib.rs` & `js/rust-bridge.js`: Đồng bộ API WASM + JS fallback (`simplifyGroupDebts`, `sanitizeChatText`) và `Object.freeze(MONEY_RUST)`.
2. **Đóng kín DevTools Console & Tăng cường Xác thực (`m.js`, `security-guard.js`, `security/database.rules.json`)**:
   - Bọc toàn bộ `m.js` trong `'use strict'` IIFE, xóa `window.render`, gỡ `window.FIREBASE_STORE` / `window.FIREBASE_READY` sau `Store.init()`, và chỉ xuất `__SOCHUNG_V4__..V8` trong môi trường Node hoặc `?selftest=1`.
   - Bổ sung `assertFreshRole()` đối chiếu vai trò trực tiếp từ DB trước các tác vụ đặc quyền (`forceMigrate`, `executeImportBackup`, `restoreTrashItem`, `togglePwUpgradeFlag`, `doCreateUser`, `doResetPw`, `doChangeRole`, xóa admin).
   - Bổ sung **Khóa nhanh PIN & Tự khóa khi rảnh** (4–6 chữ số, chữ ký HMAC trong `localStorage`, phím tắt `L`, cài đặt trong Cài đặt).
3. **Form Engine v2 & Command Palette (`m.js`)**:
   - Hỗ trợ `Enter` gửi nhanh trên 12+ form/modal (hỗ trợ cả `data-args`), `Ctrl+Enter` trong `#f_note`, chuẩn hóa `paste` và `compositionend` (IME tiếng Việt), hậu tố `vnđ`, tự xóa `.is-invalid` khi gõ lại.
   - Nâng cấp `openGroupTxn` với danh sách chọn người tham gia + xem trước phần chia trực tiếp (`#gt_prev`), điều hướng `ArrowUp`/`ArrowDown`/`.is-active` cho `Ctrl+K`.
4. **Chat v2, Tối giản công nợ Nhóm & Giao diện 6 màu đồng bộ (`m.js`, `m.css`)**:
   - Chat v2: sắp xếp theo tin chưa đọc/mới nhất, tìm kiếm hội thoại, trích dẫn trả lời (`reply_to`), emoji reactions (`👍 ❤️ 😂 🎉 ✅`), đính kèm giao dịch (`txn_ref`), đếm ký tự (`0/2000`).
   - Nhóm (`vGroupDetail`): bảng **Đề xuất thanh toán tối giản** + lọc khoản chi; Tiết kiệm & Ngân sách có KPI tổng quan và cảnh báo `>=80%`; Chi tiết & Cân nợ có nút **Sao chép nội dung CK** và dòng thời gian thanh toán.
   - Đồng bộ `svgLine` theo biến CSS `var(--credit)`/`var(--debit)`, memoize `renderChrome()`, và phủ đủ override cho cả 6 theme (`obsidian`, `ivory`, `nordic`, `matcha`, `sakura`, `ocean`).

## 4. Kiểm thử (4/4 OKI · B1–B5 & UI Audit Hardened)

```bash
node backend/scripts/run-tests.mjs    # Chạy trọn bộ 4 suite (44 + 6 + 13 + 15 = 78/78 PASS)
node tests/selftest.js                # 44/44 bài test gốc (nghiệp vụ, kế toán, XSS, CSV, multi-theme)
node tests/selftest-v9.js             # 6/6 bài test bảo mật CSP, prototype pollution, 60fps & O(N+M)
node tests/selftest-v10-50tasks.js    # 13/13 bài test V10/V11 (Rust, Bidi, PIN v2, Monorepo, Mobile/Friends)
node tests/selftest-v11-4of4.js       # 15/15 bài test 4/4 OKI, B1-B5 & UI Audit Fixes (WASM live, strict CSP, Auth-Epoch, PIN scrub, A11y, dedup)
```
