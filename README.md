# AV-Movie Recap & Review Collector v2 (0đ Serverless)

Hệ thống tự động thu thập, kiểm chứng bằng **Gemini Flash** và lưu trữ tối đa **6 video YouTube / phim** (**2 bản Tóm tắt + 1 bản Review** cho **mỗi ngôn ngữ Tiếng Việt & Tiếng Anh**, thời lượng **3 – 60 phút**) từ nguồn **TMDB** lên **Supabase**, vận hành tự động qua **GitHub Actions** & **Supabase Edge Functions**.

Xem bản đặc tả kiến trúc đầy đủ trong [`movie_recap_blueprint.md`](./movie_recap_blueprint.md).

---

## 1. Cập nhật Database trên Supabase

1. Mở project trên [Supabase Dashboard](https://supabase.com/dashboard) -> **SQL Editor**.
2. Nếu cài mới hoàn toàn: chạy [`supabase/migrations/20261126000000_init_movie_recaps.sql`](./supabase/migrations/20261126000000_init_movie_recaps.sql) trước, rồi chạy tiếp [`supabase/migrations/20261204000000_v2_bilingual_review_waterfall.sql`](./supabase/migrations/20261204000000_v2_bilingual_review_waterfall.sql).
3. Nếu nâng cấp từ v1: chỉ cần chạy file [`supabase/migrations/20261204000000_v2_bilingual_review_waterfall.sql`](./supabase/migrations/20261204000000_v2_bilingual_review_waterfall.sql) (tự mở rộng 6 video, thêm `content_type`, tạo bảng quota Waterfall và reset các phim `not_found` cũ — giữ nguyên 100% phim đã `ready`).

---

## 2. Chạy thử trên máy tính (Local Test)

```bash
cp .env.example .env
npm run test:movie -- 558449 --force
```

Chạy đồng bộ thủ công:
```bash
npm run sync:daily    # Luồng Thứ 2-7 (Queued -> 5 Retry -> Popular/Top Rated + Top 10 Similar)
npm run sync:weekend  # Luồng Chủ Nhật (Phim nổi bật 10 năm gần đây, vote_count >= 200)
```

---

## 3. Deploy Edge Function (On-Demand 2–5s cho App)

```bash
npx supabase login
npx supabase secrets set --project-ref <PROJECT_REF> \
  TMDB_API_READ_TOKEN="your-tmdb-token" \
  YOUTUBE_API_KEY="your-youtube-key" \
  GEMINI_API_KEY="your-gemini-key" \
  ONDEMAND_QUOTA_LIMIT=600 \
  BATCH_QUOTA_LIMIT=9000 \
  MAINTENANCE_QUOTA_LIMIT=0
npm run functions:deploy
```

---

## 4. Kích hoạt tự động trên GitHub Actions

Trên repo GitHub -> **Settings -> Secrets and variables -> Actions**:
- **5 Secrets bắt buộc:** `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `TMDB_API_READ_TOKEN`, `YOUTUBE_API_KEY`, `GEMINI_API_KEY`.
- **Secrets tùy chọn để tăng sản lượng (Waterfall Search):** `SERPAPI_API_KEY`, `EXA_API_KEY`, `TAVILY_API_KEY`, `BRAVE_API_KEY`, `SERPER_API_KEY` *(điền key nào hệ thống tự động kích hoạt luân phiên nguồn đó khi hết trần YouTube `search.list`)*.

Lịch chạy tự động (09:00 sáng giờ VN):
- **Thứ 2 – Thứ 7:** [`daily-sync.yml`](./.github/workflows/daily-sync.yml) (`Queued` -> tối đa 5 `Retry` -> xen kẽ page `Popular` & `Top Rated` kèm Top 10 `Similar`).
- **Chủ Nhật:** [`weekend-sync.yml`](./.github/workflows/weekend-sync.yml) (Phim nổi bật 10 năm gần đây, `vote_count >= 200`).

---

## 5. Tích hợp vào App Xem Phim

- **Bước 1 (Đọc nhanh < 100ms):**
  ```http
  GET https://<PROJECT_REF>.supabase.co/rest/v1/rpc/get_movie_recap?p_tmdb_id=558449
  apikey: <SUPABASE_ANON_KEY>
  Authorization: Bearer <SUPABASE_ANON_KEY>
  ```
- **Bước 2 (On-Demand khi `status == "unindexed"` hoặc đã quá hạn `next_retry_at`):**
  ```http
  POST https://<PROJECT_REF>.supabase.co/functions/v1/resolve-movie-recap
  Authorization: Bearer <SUPABASE_ANON_KEY>
  Content-Type: application/json

  {"tmdb_id": 558449}
  ```

Cả 2 bước đều trả về cùng 1 JSON Object (mảng `videos` tối đa 6 phần tử, mỗi phần tử có `language: "vi" | "en"` và `content_type: "recap" | "review"`):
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
      "content_type": "recap",
      "view_count": 452000,
      "comment_count": 612,
      "is_embeddable": true
    }
  ]
}
```