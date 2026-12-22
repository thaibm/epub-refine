# edit-epub

Công cụ biên tập, chuẩn hoá và tạo sách EPUB song ngữ bằng AI (Gemini / Antigravity), tối ưu hiển thị chuẩn EPUB 3 Pop-up Footnote cho Kindle, Apple Books và Kobo.

## Tính năng chính

- **Tạo EPUB Song ngữ Anh – Việt (`bilingual` / `translate`)**: Hỗ trợ 2 chế độ hiển thị chú thích pop-up `[*]` (bản dịch làm nội dung chính hoặc bản gốc làm nội dung chính), tích hợp cache bản dịch giúp chuyển đổi qua lại giữa 2 chế độ mà không tốn lại token AI.
- **Biên tập EPUB tự động (`start`)**: Chuẩn hoá H1, chèn H2/H3, sửa lỗi chính tả, tách/gộp chương và đồng bộ Mục lục (`nav.xhtml`, `toc.ncx`).
- **Quản lý chú thích (`footnote`)**: Kiểm tra, sửa liên kết gãy, nâng cấp chuẩn EPUB 3 Pop-up và đánh số lại chú thích.
- **Chuyển PDF sang EPUB workspace (`pdf`)**: Hỗ trợ cả PDF dạng văn bản (digital) và PDF scan (OCR).
- **Quy trình an toàn với Git (`unpack` / `pack` / `toc` / `inspect`)**: Tự động giải nén vào `workspace/` kèm Git tracking để duyệt `git diff` trước khi đóng gói thành `.epub`.

---

## Cài đặt & Cấu hình

### 1. Cài đặt dependencies

```bash
pnpm install
```

### 2. Cấu hình `.env`

Sao chép file mẫu `.env.example` thành `.env` và điền thông tin:

```bash
cp .env.example .env
```

Các biến môi trường chính:

```env
# Chọn AI provider: gemini (mặc định) hoặc agy (Antigravity CLI)
AI_PROVIDER=gemini

# --- Cấu hình Gemini API (khi AI_PROVIDER=gemini) ---
# Gemini API Key (hỗ trợ nhiều key phân cách bằng dấu phẩy để xoay tua tăng hạn mức)
GEMINI_API_KEY=AIzaSyKey1...,AIzaSyKey2...
GEMINI_MODEL=gemini-3.6-flash

# --- Cấu hình Antigravity CLI (khi AI_PROVIDER=agy) ---
# Model sử dụng qua Antigravity CLI (mặc định: gemini-4-hydrogen-low)
AGY_MODEL=gemini-4-hydrogen-low
# Tuỳ chọn nâng cao:
# AGY_BIN=agy
# AGY_TIMEOUT=180s

# Chế độ chú thích pop-up cho mode song ngữ (bilingual):
# - original   (mặc định): Bản dịch tiếng Việt là nội dung chính, bản gốc là chú thích [*]
# - translated           : Bản gốc giữ nguyên là nội dung chính, bản dịch tiếng Việt là chú thích [*]
BILINGUAL_NOTE_LANG=original
```

#### Hướng dẫn cấu hình `AGY_MODEL` (Antigravity CLI)

Biến `AGY_MODEL` được dùng khi bạn chạy bằng Antigravity CLI (`AI_PROVIDER=agy` trong `.env` hoặc truyền cờ `--provider agy`), không cần `GEMINI_API_KEY`:

- **Xem danh sách model khả dụng:** chạy `agy models` trong terminal để lấy đúng tên model cần điền vào `AGY_MODEL`.
- **Thứ tự ưu tiên:** cờ CLI `-m, --model <name>` > biến `AGY_MODEL` trong `.env` > mặc định (`gemini-4-hydrogen-low`).
- **Tuỳ chọn bổ sung:** đặt `AGY_BIN` nếu lệnh `agy` không nằm trong `PATH`, và `AGY_TIMEOUT` (mặc định `180s`) nếu chương dài cần thời gian xử lý lâu hơn.

**Gợi ý chọn model theo nhu cầu:**

| Nhóm model | Giá trị `AGY_MODEL` tiêu biểu | Gói hỗ trợ | Khi nào nên sử dụng |
|---|---|---|---|
| **Gemini Hydrogen** *(mặc định)* | `gemini-4-hydrogen-low`, `-medium`, `-high`, `-xhigh` | Mọi gói (kể cả Free) | **Dịch song ngữ hàng loạt (`bilingual`)** cho sách phổ thông, biên tập nhanh (`start`). Nhanh và tiết kiệm quota nhất. |
| **Gemini Helium** | `gemini-helium-low`, `-medium`, `-high`, `-xhigh` | Mọi gói (kể cả Free) | Muốn bản dịch tự nhiên hơn hoặc sách có nhiều thuật ngữ mà vẫn giữ tốc độ tốt và dùng được trên gói Free. |
| **Gemini Carbon** | `gemini-4-carbon-low`, `-medium`, `-high` | AI Pro / Ultra / Enterprise | **Sách chuyên ngành, học thuật, kỹ thuật** hoặc phân tích cấu trúc sách phức tạp (`start`). |
| **Gemini Neon** | `gemini-4-neon-low`, `-medium`, `-high`, `-xhigh` | AI Pro / Ultra / Enterprise | Model Gemini suy luận mạnh nhất. Dùng cho **chương rất khó, lập luận phức tạp** cần độ chính xác cao. |
| **Claude Sonnet 5.5** | `claude-sonnet-5-5-low`, `-medium`, `-high` | AI Pro (trả phí) / Ultra / Enterprise | **Tiểu thuyết, văn học, hồi ký, sách kỹ năng** cần văn phong tiếng Việt mượt mà, giàu sắc thái. |
| **Claude Opus 5.5** | `claude-opus-5-5-low`, `-medium`, `-high` | AI Pro (trả phí) / Ultra / Enterprise | Chất lượng văn phong cao nhất nhưng chậm và tốn quota. Chỉ nên dùng cho **tác phẩm văn học/triết học khó** hoặc chương trọng điểm. |

**Ý nghĩa hậu tố mức suy luận (`-low`, `-medium`, `-high`, `-xhigh`):**

- `-low`: Nhanh nhất, ít tốn quota nhất — **khuyên dùng cho `bilingual`** vì dịch theo batch ít cần suy luận nhiều bước.
- `-medium`: Cân bằng giữa tốc độ và độ sâu — phù hợp cho **sách chuyên ngành** hoặc lệnh `start` (phân tích heading/mục lục).
- `-high` / `-xhigh`: Suy luận sâu nhưng chậm hơn đáng kể (nên tăng `AGY_TIMEOUT=300s` để tránh timeout) — chỉ nên dùng cho chương khó, tránh bật cho toàn bộ sách dài.
- *Lưu ý:* Các model `gemini-pro-orchestrator*` được thiết kế cho tác vụ agent nhiều bước, không nên dùng cho chế độ gọi 1-shot của `edit-epub`.

**Ví dụ ghi đè nhanh qua CLI:**

```bash
# Dịch sách văn học bằng Claude Sonnet mức low (mượt mà, tốc độ tốt)
pnpm run bilingual -- -i 1 --provider agy -m claude-sonnet-5-5-low --pack

# Dịch nhanh sách phổ thông bằng Gemini Hydrogen mặc định
pnpm run bilingual -- -i 1 --provider agy -m gemini-4-hydrogen-low --pack
```

Đặt các file `.epub` (hoặc `.pdf`) nguồn vào thư mục `input/`. File thành phẩm khi đóng gói sẽ nằm trong `output/`.

---

## Chế độ Song ngữ (`bilingual` / `translate`)

Lệnh `pnpm run bilingual` (hoặc alias `pnpm run translate`) dịch sách và tạo chú thích pop-up chuẩn EPUB 3 (`chuthich.html`) hoạt động tốt trên Kindle, Apple Books, Kobo.

### 2 chế độ hiển thị chú thích (`--note-lang`)

| Thành phần | `--note-lang original` *(mặc định)* | `--note-lang translated` *(bản gốc là chính)* |
|---|---|---|
| **Nội dung chính mỗi đoạn** | Bản dịch tiếng Việt | **Giữ nguyên 100% bản gốc** (bảo toàn `<em>`, `<strong>`, link, anchor) |
| **Nội dung pop-up `[*]`** | Văn bản gốc tiếng Anh (`lang="en"`) | **Bản dịch tiếng Việt** (`lang="vi"`) |
| **Tiêu đề chương `<h1>`** | Thay bằng tiêu đề tiếng Việt | Giữ nguyên H1 gốc + gắn `[*]` chứa bản dịch tiếng Việt |
| **Chú thích gốc của tác giả** | Thay bằng bản dịch tiếng Việt | Giữ nguyên chú thích gốc + gắn `[*]` chứa bản dịch tiếng Việt |
| **Mục lục (`nav.xhtml`, `toc.ncx`)** | Dịch sang tiếng Việt | Giữ nguyên mục lục gốc (và lọc anchor chết) |
| **Metadata `dc:language`** | Đổi sang `vi` | Giữ nguyên ngôn ngữ gốc (để tra từ điển chuẩn trên Kindle/Apple Books) |
| **Tên file khi `--pack`** | `<tên-sách>-Bilingual.epub` | `<tên-sách>-Bilingual-OriginalMain.epub` |

> **Thứ tự ưu tiên cấu hình:** Cờ CLI `--note-lang` > biến `BILINGUAL_NOTE_LANG` trong `.env` > mặc định (`original`).

### Ví dụ sử dụng

```bash
# 1. Mode mặc định: Bản dịch tiếng Việt là chính, bản gốc là chú thích [*]
pnpm run bilingual -- -i 1 --pack

# 2. Mode bản gốc là chính, bản dịch tiếng Việt là chú thích [*]
pnpm run bilingual -- -i 1 --note-lang translated --pack

# 3. Tuỳ chỉnh batch size, model hoặc provider
pnpm run bilingual -- -i "Psychology of Money" --note-lang translated -b 40 --pack
```

### Chuyển đổi giữa 2 chế độ không tốn lại token AI (Translation Cache)

Trong quá trình dịch, hệ thống tự động lưu bản dịch từng chương vào `workspace/.bilingual_translations.json` (file ẩn này sẽ không bị đóng gói vào EPUB).

Khi bạn đã dịch xong một cuốn sách ở chế độ này và muốn xuất thêm phiên bản ở chế độ ngược lại, chỉ cần chạy lại với `--note-lang` mới **(không dùng `--fresh`)**:

```bash
# Ví dụ: Đã dịch xong bản gốc chính, muốn xuất thêm bản tiếng Việt chính (0 AI calls)
pnpm run bilingual -- --note-lang original --pack
```

Hệ thống sẽ tự động:
1. Khôi phục bản gốc sạch từ file EPUB nguồn.
2. Giữ lại `.bilingual_translations.json`, `book_context.json` và `glossary.json`.
3. Tái áp dụng toàn bộ bản dịch từ cache sang chế độ mới mà không gọi lại AI.

> **Lưu ý:** Nếu `workspace/` chứa sách đã dịch từ phiên bản cũ (chưa có `.bilingual_translations.json`), lần đầu chuyển chế độ cần chạy kèm `--fresh` để tạo cache.

### Danh sách tuỳ chọn của `bilingual`

| Tuỳ chọn | Mô tả |
|---|---|
| `-i, --input <query>` | Số thứ tự `[1-N]`, tên file hoặc từ khoá file EPUB trong `input/` |
| `-d, --dir <path>` | Thư mục workspace làm việc (mặc định: `./workspace`) |
| `--note-lang <mode>` | `original` (gốc là chú thích) hoặc `translated` (dịch là chú thích) |
| `-b, --batch-size <n>` | Số đoạn văn mỗi request AI (mặc định: `40`, khuyến nghị `35-50`) |
| `-m, --model <name>` | Ghi đè tên model AI (`AGY_MODEL` / `GEMINI_MODEL`) |
| `--provider <name>` | Chọn AI provider: `agy` hoặc `gemini` |
| `--fresh` | Dịch lại từ đầu (xoá checkpoint & cache cũ) |
| `--pack` / `--no-pack` | Tự động đóng gói ra file `.epub` trong `output/` sau khi hoàn tất |

---

## Các lệnh khác

| Lệnh | Mô tả |
|---|---|
| `pnpm start -- -i <query>` | Biên tập EPUB bằng AI (chuẩn hoá H1, chèn H2/H3, sửa chính tả, TOC) |
| `pnpm run unpack -- -i <query>` | Giải nén EPUB ra `workspace/` kèm Git repo để theo dõi diff |
| `pnpm run pack` | Đóng gói `workspace/` thành file `.epub` trong `output/` |
| `pnpm run toc` | Đồng bộ lại Mục lục (`nav.xhtml`, `toc.ncx`) từ cấu trúc heading hiện tại |
| `pnpm run footnote -- --all` | Kiểm tra, sửa liên kết gãy và nâng cấp chú thích chuẩn EPUB 3 Pop-up |
| `pnpm run inspect -- -i <query>` | Kiểm tra nhanh cấu trúc spine, metadata và file bên trong EPUB |
| `pnpm run pdf -- -i <query>` | Trích xuất PDF (digital/scan) sang workspace EPUB chuẩn |
| `pnpm run build` | Biên dịch TypeScript sang thư mục `dist/` |

> Mẹo: Sau khi chạy bất kỳ lệnh chỉnh sửa nào mà chưa `--pack`, bạn có thể kiểm tra toàn bộ thay đổi bằng `git -C workspace diff` trước khi chạy `pnpm run pack`.
