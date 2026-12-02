# AV-Movie Recap Collector (0đ Serverless)

Hệ thống tự động thu thập, kiểm chứng bằng AI (**Gemini Flash**) và lưu trữ tối đa **Top 3 video YouTube tóm tắt cốt truyện phim (6 – 40 phút)** từ nguồn dữ liệu **TMDB** lên **Supabase**, vận hành tự động qua **GitHub Actions** & **Supabase Edge Functions**.

---

## 1. Khởi tạo Database trên Supabase (1 lần duy nhất)

1. Mở project của bạn trên [Supabase Dashboard](https://supabase.com/dashboard) -> vào mục **SQL Editor**.
2. Copy toàn bộ nội dung file [`supabase/migrations/20261126000000_init_movie_recaps.sql`](./supabase/migrations/20261126000000_init_movie_recaps.sql) dán vào SQL Editor và nhấn **Run**.

---

## 2. Chạy thử trên máy tính (Local Test)

```bash
cd /Users/lap16827/PhucNguyen/AV-Movie-Recap
cp .env.example .env
```

Điền 4 bộ key vào file `.env`, sau đó test thử ngay với một bộ phim bất kỳ (ví dụ `558449` - *Gladiator II*):

```bash
npm run test:movie -- 558449
```

Nếu muốn chạy quét thử mẻ phim Hot đầu tiên ngay từ máy tính:

```bash
npm run sync:daily
```

---

## 3. Deploy Edge Function (On-Demand 2–5s cho App)

Chạy tại thư mục gốc của dự án `AV-Movie-Recap`:

```bash
# 1. Đăng nhập và liên kết với Supabase Project của bạn (lấy Project Ref từ URL https://<PROJECT_REF>.supabase.co)
npx supabase login
npx supabase link --project-ref <PROJECT_REF>

# 2. Đẩy các biến môi trường bí mật lên Supabase Edge Functions
npx supabase secrets set \
  TMDB_API_READ_TOKEN="your-tmdb-token" \
  YOUTUBE_API_KEY="your-youtube-key" \
  GEMINI_API_KEY="your-gemini-key"

# 3. Deploy hàm resolve-movie-recap
npm run functions:deploy
```

*(Lưu ý: `SUPABASE_URL`, `SUPABASE_ANON_KEY` và `SUPABASE_SERVICE_ROLE_KEY` đã được Supabase tự động tiêm sẵn vào Edge Function nên bạn không cần set tay 3 biến đó).*

---

## 4. Kích hoạt chạy tự động hàng ngày trên GitHub Actions

Trên repo GitHub của dự án, vào **Settings -> Secrets and variables -> Actions -> New repository secret** và thêm 5 secrets sau:

- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- `TMDB_API_READ_TOKEN`
- `YOUTUBE_API_KEY`
- `GEMINI_API_KEY`

Sau khi push code lên nhánh chính trên GitHub:
- Vào tab **Actions** -> chọn **Recap Collector - Daily Sync** -> bấm **Run workflow** để kích hoạt lần chạy đầu tiên trên mây.
- Từ đó về sau hệ thống tự chạy mỗi ngày lúc **09:00 sáng (giờ VN)** và dọn link chết mỗi **Chủ Nhật 10:00 sáng (giờ VN)**.

---

## 5. Tích hợp vào App Xem Phim

- **Bước 1 (Đọc nhanh < 100ms):**
  ```http
  GET https://<PROJECT_REF>.supabase.co/rest/v1/rpc/get_movie_recap?p_tmdb_id=558449
  apikey: <SUPABASE_ANON_KEY>
  Authorization: Bearer <SUPABASE_ANON_KEY>
  ```
- **Bước 2 (Chỉ gọi khi Bước 1 trả về `"status": "unindexed"` hoặc đã quá hạn `next_retry_at`):**
  ```http
  POST https://<PROJECT_REF>.supabase.co/functions/v1/resolve-movie-recap
  Authorization: Bearer <SUPABASE_ANON_KEY>
  Content-Type: application/json

  {"tmdb_id": 558449}
  ```

Cả 2 bước đều trả về cùng một JSON Object đồng nhất:
```json
{
  "tmdb_id": 558449,
  "status": "ready",
  "resolved_language": "vi",
  "next_retry_at": null,
  "videos": [
    {
      "rank": 1,
      "youtube_video_id": "dQw4w9WgXcQ",
      "youtube_url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      "title": "Tóm Tắt Phim Võ Sĩ Giác Đấu 2 | Hành Trình Báo Thù La Mã",
      "channel_title": "Tóm Tắt Phim Hay",
      "thumbnail_url": "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
      "duration_seconds": 1045,
      "language": "vi",
      "view_count": 452000,
      "comment_count": 612,
      "is_embeddable": true
    }
  ]
}
```
