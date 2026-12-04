# Blueprint v2: Hệ Thống Thu Thập & Phục Vụ Video Tóm Tắt + Review Phim (0đ)

Tài liệu đặc tả thiết kế kỹ thuật chuẩn cho dự án **AV-Movie-Recap**: thu thập, kiểm chứng bằng AI và lưu trữ tối đa **6 video YouTube / phim** (**2 bản Tóm tắt + 1 bản Review** cho **mỗi ngôn ngữ Tiếng Việt & Tiếng Anh**) từ nguồn **TMDB**, đảm bảo **chi phí vận hành 0đ**, ưu tiên phim nổi bật trước và tự tìm bổ sung On-Demand cho phim hiếm.

---

## 1. Tổng Quan Kiến Trúc & Quyết Định Thiết Kế (v2)

| Hạng mục | Quyết định đã chốt (v2) | Lý do kỹ thuật |
| :--- | :--- | :--- |
| **Database & Read API** | **Supabase Free Tier** (PostgreSQL 500MB + PostgREST) | REST API không giới hạn số lượt đọc (giới hạn thực tế 5GB egress/tháng ≈ 2,5–5 triệu lượt đọc). |
| **Batch Pre-crawl** | **GitHub Actions** (Thứ 2–7 `daily-sync.yml` & Chủ Nhật `weekend-sync.yml`) | Tách riêng lịch ngày thường (Popular/Top Rated + Similar) và cuối tuần (Phim nổi bật 10 năm gần đây). Bỏ weekly healthcheck để dồn 100% quota cho crawl. |
| **On-Demand Worker** | **Supabase Edge Function** (`resolve-movie-recap`, Deno / TypeScript) | Chạy song song tìm kiếm VI + EN và 1 lần kiểm định Gemini gộp, phản hồi 2–5 giây cho phim chưa có trong DB. |
| **Nguồn phim TMDB** | Chỉ **Phim lẻ (`movie`) đã phát hành** (`release_date <= hôm nay`, `!adult`) | Tránh lãng phí quota vào phim chưa chiếu hoặc nội dung không phù hợp. |
| **Chiến lược ưu tiên phim** | **Thứ 2–7:** `queued` -> tối đa **5** `retry_due`/ngày -> xen kẽ từng page `Popular` & `Top Rated` (mỗi phim kèm **Top 10 `similar`** page 1 theo `vote_count` giảm dần). **Chủ Nhật:** Phim nổi bật **10 năm gần đây** (`vote_count >= 200`, `sort_by=popularity.desc`). | Đảm bảo phim bom tấn/nổi bật và cụm phim liên quan luôn được cào sớm nhất, không bị sa lầy vào phim ít người biết. |
| **Tìm kiếm danh sách Video** | **Waterfall Multi-Provider:** `YouTube search.list` -> `SerpApi` -> `Exa` -> `Tavily` -> `Brave` -> `Serper` *(tự kích hoạt theo API key có sẵn, có trần cứng trong DB)* | Khi hết trần YouTube `search.list`, tự động chuyển sang các Search API miễn phí khác lấy `videoId`, rồi vẫn gọi chung **YouTube `videos.list` (1 unit / 50 video)** để lấy metadata chính xác 100%. |
| **Ngôn ngữ & Nội dung** | **Song ngữ cả Việt (`vi`) & Anh (`en`)**: mỗi ngôn ngữ tối đa **2 `recap` + 1 `review`** (tối đa **6 video / phim**) | Phục vụ đầy đủ người dùng cần cả tóm tắt cốt truyện lẫn đánh giá/phân tích cho cả hai ngôn ngữ. |
| **Khoảng thời lượng chuẩn** | **3 – 60 phút (`180s – 3600s`)** cho cả `recap` và `review` | Bao phủ từ review nhanh 3–5 phút tới video tóm tắt/phân tích chuyên sâu 40–60 phút, vẫn lọc cứng trailer & phim lậu full. |
| **Kiểm chứng & Tối ưu Gemini 0đ** | **Gộp duy nhất 1 request Gemini / phim** cho cả ứng viên VI + EN + chuỗi fallback đa model Flash / Flash-Lite | Giảm **50%** số lượt gọi Gemini (RPD/RPM), tiết kiệm token hồ sơ TMDB và tận dụng pool miễn phí riêng của từng model Flash/Flash-Lite. |
| **API Contract (`get_movie_recap`)** | Giữ mảng phẳng `videos` (tối đa 6 phần tử, **không thêm `available_languages`**), bổ sung `content_type: "recap" \| "review"` | Tương thích ngược 100% với model phía App Client; Bước 1 (DB) và Bước 2 (Edge Function) trả về cùng 1 JSON Object đồng nhất. |

```mermaid
flowchart TD
    subgraph App["Ứng dụng Xem Phim (Client App)"]
        U["Người dùng mở Chi tiết Phim (tmdb_id)"] --> R["Bước 1: GET /rpc/get_movie_recap (< 100ms)"]
        R -->|"status = ready"| PLAY["Hiển thị tối đa 6 Video (VI/EN x 2 Recap + 1 Review)"]
        R -->|"status = not_found / queued (chưa tới hạn retry)"| HIDE["Ẩn mục Tóm tắt/Review (0 quota)"]
        R -->|"unindexed hoặc tới hạn retry"| OD["Bước 2: POST /functions/v1/resolve-movie-recap"]
    end

    subgraph Cloud["Hạ tầng 0đ (Supabase + GitHub Actions)"]
        OD --> EF["Edge Function (On-Demand)"]
        GHA_DAILY["GitHub Actions Mon-Sat (Popular/Top Rated + Top 10 Similar)"] --> CORE["Shared Collector Core (TypeScript)"]
        GHA_WEEKEND["GitHub Actions Sun (Recent 10Y, vote_count >= 200)"] --> CORE
        EF --> CORE
        CORE --> TMDB["1. TMDB API (Title VI/EN, Overview, Cast, Year)"]
        TMDB --> WF["2. Waterfall Search VI + EN (YouTube -> SerpApi -> Exa -> Tavily -> Brave -> Serper)"]
        WF --> YTV["3. YouTube videos.list (1 unit) + Lọc cứng 3-60 phút"]
        YTV --> AI["4. 1 Call Gemini gộp VI+EN (Phân loại Recap vs Review + Độ khớp)"]
        AI --> RANK["5. Chấm điểm -> Chọn VI (2 Recap + 1 Review) + EN (2 Recap + 1 Review)"]
        RANK --> DB[("Supabase PostgreSQL")]
    end

    OD -->|"Trả về JSON đồng nhất"| PLAY
```

---

## 2. Database Schema & Migrations (Supabase PostgreSQL)

Schema gồm 5 bảng chính (xem chi tiết tại [20261126000000_init_movie_recaps.sql](./supabase/migrations/20261126000000_init_movie_recaps.sql) và [20261204000000_v2_bilingual_review_waterfall.sql](./supabase/migrations/20261204000000_v2_bilingual_review_waterfall.sql)):

1. **`movie_recap_status`**: 1 dòng / `tmdb_id`, quản lý `status` (`ready` | `not_found` | `queued` | `searching`), `video_count` (`0..6`), `resolved_language` (`vi` ưu tiên nếu có bản Việt, else `en`), `next_retry_at`, `locked_until`.
2. **`movie_recap_videos`**: tối đa **6 dòng / `tmdb_id`**, `rank` (`1..6`), `duration_seconds` (`180..3600`), `language` (`vi` | `en`), **`content_type` (`recap` | `review`)**, kèm `view_count`, `comment_count`, `is_embeddable`, `match_confidence`, `final_score`, `ai_reason`.
3. **`youtube_quota_daily`**: đếm quota YouTube theo múi giờ Google (`America/Los_Angeles`) với RPC nguyên tử `try_consume_youtube_quota`.
4. **`search_provider_quota`**: đếm hạn mức ngày / tháng / lifetime của từng Search Provider bên thứ 3 (`serpapi`, `exa`, `tavily`, `brave`, `serper`) qua RPC nguyên tử `try_consume_search_provider_quota`.
5. **`tmdb_crawl_cursor`**: lưu trạng thái phân trang bằng cột `state JSONB` cho 2 con trỏ độc lập:
   - `popular_top_rated`: `{ "active_feed": "popular" | "top_rated", "popular_page": N, "top_rated_page": M }`
   - `weekend_recent_10y`: `{ "page": P }`

> [!IMPORTANT]
> Khi nâng cấp v2, migration **chỉ reset `next_retry_at = NOW()` cho các phim `status = 'not_found'`** để quét lại với bộ query & khung thời lượng 3–60 phút mới; **giữ nguyên 100% các phim đã `ready`** (video cũ mặc định mang `content_type = 'recap'`).

---

## 3. Phân Bổ Ngân Sách Quota & Waterfall Search Providers

### 3.1. YouTube Data API v3 (`10.000 units/ngày`, reset 00:00 `America/Los_Angeles`)

| Nhóm tác vụ | Trần Quota / ngày | Ghi chú |
| :--- | :--- | :--- |
| **Batch Cron (Mon–Sun)** | **`9.000 units`** | Nếu chưa cấu hình provider ngoài: dùng đủ `9.000u` cho `search.list + videos.list` (~44 phim song ngữ/ngày). Nếu có provider ngoài: giới hạn `search.list` ở `8.500u` và **dự trữ `500u`** chuyên cho `videos.list` (1 unit/lần) của các provider ngoài. |
| **On-Demand (Edge Function)** | **`600 units`** | ~2–3 phim song ngữ/ngày từ App (nếu cạn YouTube, có thể fallback sang provider ngoài đã cấu hình). |
| **Đệm an toàn (Safety Buffer)** | **`400 units`** | Giữ tổng tiêu thụ ≤ `9.600 / 10.000 units`. |

### 3.2. Chuỗi Waterfall Search Providers (Tự kích hoạt theo biến môi trường)

Mọi provider ngoài đều **tùy chọn (optional)** — có điền key thì hệ thống tự đưa vào chuỗi thác đổ, chưa điền thì tự bỏ qua:

| Thứ tự | Provider | Biến môi trường | Trần mặc định an toàn (0đ) | Chi phí YouTube |
| :--- | :--- | :--- | :--- | :--- |
| **1** | **YouTube `search.list`** | `YOUTUBE_API_KEY` | `8.500u` – `9.000u` / ngày | `101u` / ngôn ngữ |
| **2** | **SerpApi (`engine=youtube`)** | `SERPAPI_API_KEY` | `8` req/ngày, `240` req/tháng | `1u` (`videos.list`) |
| **3** | **Exa Search (`youtube.com`)** | `EXA_API_KEY` | `65` req/ngày, `1.950` req/tháng | `1u` (`videos.list`) |
| **4** | **Tavily Search (`youtube.com`)** | `TAVILY_API_KEY` | `32` req/ngày, `960` req/tháng | `1u` (`videos.list`) |
| **5** | **Brave Search (`site:youtube.com`)** | `BRAVE_API_KEY` | `30` req/ngày, `950` req/tháng | `1u` (`videos.list`) |
| **6** | **Serper.dev (`site:youtube.com`)** | `SERPER_API_KEY` | `100` req/ngày, `2.450` lifetime | `1u` (`videos.list`) |

---

## 4. Thuật Toán Thu Thập, Kiểm Chứng & Xếp Hạng (5 Bước)

1. **Bước 1 — Hồ sơ gốc từ TMDB (0 YouTube quota):**
   - `GET /3/movie/{tmdb_id}?language=vi-VN&append_to_response=translations,credits`
   - Gatekeeping: bỏ qua nếu không tồn tại, `adult = true`, hoặc `release_date > hôm nay`.
2. **Bước 2 — Tìm ứng viên song ngữ VI + EN qua Waterfall Providers:**
   - **Query Tiếng Việt (`vi`):** `review tóm tắt phim ${primaryTitle}` *(không gắn cứng năm phát hành để tránh bỏ sót các kênh VN không ghi năm; chỉ bổ sung `originalTitle` hoặc `releaseYear` khi tên phim quá ngắn ≤ 5 ký tự hoặc chỉ có 1 từ)*.
   - **Query Tiếng Anh (`en`):** `${englishTitle} ${releaseYear} movie recap review`.
   - Với chế độ On-Demand: chạy song song tìm kiếm `vi` và `en` bằng `Promise.all` để giữ độ trễ 2–5 giây.
3. **Bước 3 — Lấy chi tiết bằng YouTube `videos.list` (1 unit) & Lọc cứng 3–60 phút:**
   - Giữ video `public`, `processed`, không livestream, thời lượng **`180s – 3600s` (3 – 60 phút)**.
   - Loại bỏ tiêu đề trailer, nhạc phim/OST, hậu trường, họp báo, reaction, và **loại tuyệt đối bản phim lậu full** (`full movie`, `phim full`, `trọn bộ`, `thuyết minh full`, `vietsub full`).
   - Giữ tối đa **14 ứng viên / ngôn ngữ** (tổng tối đa 28 ứng viên sau khi khử trùng `video_id`).
4. **Bước 4 — 1 Request Gemini Flash gộp chung VI + EN (Cách 0đ):**
   - Gửi 1 lần duy nhất toàn bộ ứng viên đã gộp kèm hồ sơ TMDB.
   - Gemini trả JSON ép kiểu (`responseSchema`) cho từng `video_id`:
     - `is_exact_movie_match`: đúng bộ phim & đúng phần phát hành năm `release_year`.
     - `content_type`: `"recap"` (kể cốt truyện — tính cả kênh VN đặt tít "Review phim" nhưng nội dung kể cốt truyện) | `"review"` (đánh giá, phê bình, phân tích, cảm nhận, giải thích ý nghĩa) | `"other"` (loại).
     - `detected_language`: `"vi" | "en" | "other"`.
     - `match_confidence`: `0..100` (đậu khi `>= 70`).
   - Chuỗi fallback model tự động xoay khi gặp `429`/timeout: `gemini-3.5-flash` -> `gemini-3.8-flash` -> `gemini-3.5-flash-lite` -> `gemini-3.1-flash-lite` -> `gemini-2.5-flash` -> `gemini-2.5-flash-lite`.
5. **Bước 5 — Chấm điểm & Chọn tối đa 6 Video:**

$$
\text{final\_score} = 0.55 \times C_{\text{match}} + 0.25 \times S_{\text{views}} + 0.12 \times S_{\text{comments}} + 0.08 \times B_{\text{embed}}
$$

   - Chọn độc lập cho từng ngôn ngữ (`vi` và `en`): **tối đa 2 `recap` + tối đa 1 `review`** theo `final_score` giảm dần.
   - Sắp xếp đầu ra theo thứ tự `vi (recap 1..2, review 1)` -> `en (recap 1..2, review 1)` và đánh số `rank = 1..N` (tối đa 6).

---

## 5. Lịch Trình Cron Tự Động (GitHub Actions)

1. **Ngày thường — Thứ 2 đến Thứ 7 (`02:00 UTC` / `09:00 VN` — [daily-sync.yml](./.github/workflows/daily-sync.yml)):**
   - **Ưu tiên 1 (`queued`):** Quét hết các phim trong hàng đợi On-Demand.
   - **Ưu tiên 2 (`retry_due`):** Quét tối đa **5 phim `not_found`/ngày** đã tới hạn thử lại.
   - **Ưu tiên 3 (Luồng chính — Xen kẽ `Popular` & `Top Rated` + Top 10 `Similar`):**
     - Đọc con trỏ `popular_top_rated` (`active_feed`, `popular_page`, `top_rated_page`).
     - Duyệt từng phim trong page hiện tại của `active_feed`:
       1. Nếu phim gốc chưa có trong DB -> crawl ngay.
       2. Lấy page 1 của `/movie/{id}/similar` (lọc đã phát hành, `!adult`), sắp xếp `vote_count` giảm dần lấy **Top 10** -> crawl tất cả các phim chưa có trong DB thuộc Top 10 này rồi mới sang phim kế tiếp.
     - Hết page -> tăng số trang cho list vừa xong và **đảo sang list kia** (`popular` <-> `top_rated`), lưu con trỏ. Nếu chạm trần quota giữa trang -> giữ nguyên con trỏ page để hôm sau tự bỏ qua các phim đã có và đi tiếp đúng phần còn lại.
2. **Cuối tuần — Chủ Nhật (`02:00 UTC` / `09:00 VN` — [weekend-sync.yml](./.github/workflows/weekend-sync.yml)):**
   - Thay thế hoàn toàn `weekly-healthcheck.yml`.
   - Quét `/3/discover/movie` lọc **phim nổi bật 10 năm gần đây** (`primary_release_date.gte = hôm nay - 10 năm`, `primary_release_date.lte = hôm nay`, `vote_count.gte = 200`, `sort_by = popularity.desc`), lưu con trỏ riêng `weekend_recent_10y`.

---

## 6. App API Contract (`get_movie_recap` & `resolve-movie-recap`)

Cả Bước 1 (`GET /rest/v1/rpc/get_movie_recap?p_tmdb_id=558449`) và Bước 2 (`POST /functions/v1/resolve-movie-recap`) trả về **đúng 1 cấu trúc JSON đồng nhất**:

```json
{
  "tmdb_id": 558449,
  "status": "ready",
  "resolved_language": "vi",
  "next_retry_at": null,
  "videos": [
    {
      "rank": 1,
      "youtube_video_id": "abc123xyz01",
      "youtube_url": "https://www.youtube.com/watch?v=abc123xyz01",
      "title": "Review Phim Võ Sĩ Giác Đấu 2 | Tóm Tắt Toàn Bộ Cốt Truyện",
      "channel_title": "Tóm Tắt Phim Hay",
      "thumbnail_url": "https://i.ytimg.com/vi/abc123xyz01/hqdefault.jpg",
      "duration_seconds": 1045,
      "language": "vi",
      "content_type": "recap",
      "view_count": 452000,
      "comment_count": 612,
      "is_embeddable": true
    },
    {
      "rank": 3,
      "youtube_video_id": "def456uvw02",
      "youtube_url": "https://www.youtube.com/watch?v=def456uvw02",
      "title": "Đánh Giá Võ Sĩ Giác Đấu 2: Có Xứng Tầm Phần 1?",
      "channel_title": "Phê Phim",
      "thumbnail_url": "https://i.ytimg.com/vi/def456uvw02/hqdefault.jpg",
      "duration_seconds": 780,
      "language": "vi",
      "content_type": "review",
      "view_count": 320000,
      "comment_count": 940,
      "is_embeddable": true
    }
  ]
}
```

---

## 7. Cấu Trúc Mã Nguồn

```text
AV-Movie-Recap/
├── movie_recap_blueprint.md                                    # Tài liệu kiến trúc chuẩn v2
├── supabase/
│   ├── migrations/
│   │   ├── 20261126000000_init_movie_recaps.sql                # Schema v1 gốc
│   │   └── 20261204000000_v2_bilingual_review_waterfall.sql    # Migration v2 (6 video, content_type, waterfall quota)
│   └── functions/
│       ├── _shared/
│       │   ├── types.ts                                        # Kiểu dữ liệu dùng chung
│       │   ├── env.ts                                          # Nạp env & cấu hình provider
│       │   ├── tmdb.ts                                         # TMDB profile, Popular/Top Rated, Top 10 Similar, Recent 10Y
│       │   ├── search-providers.ts                             # Waterfall Search (YouTube/SerpApi/Exa/Tavily/Brave/Serper)
│       │   ├── youtube.ts                                      # Query builder, videos.list (1u) & hard filter 3-60p
│       │   ├── gemini-verifier.ts                              # 1 call Gemini gộp VI+EN & fallback đa model Flash
│       │   ├── scorer.ts                                       # Chấm điểm & chọn VI (2 recap + 1 review) + EN (2 recap + 1 review)
│       │   ├── supabase-admin.ts                               # REST/RPC client cho Supabase
│       │   └── pipeline.ts                                     # Điều phối luồng song ngữ + khóa DB + lưu kết quả
│       └── resolve-movie-recap/
│           └── index.ts                                        # Edge Function On-Demand
├── scripts/
│   ├── daily-sync.ts                                           # Cron Thứ 2-7 (Queued -> 5 Retry -> Popular/Top Rated + Top 10 Similar)
│   ├── weekend-sync.ts                                         # Cron Chủ Nhật (Phim nổi bật 10 năm gần đây, vote_count >= 200)
│   └── test-single-movie.ts                                    # Test nhanh 1 bộ phim trên máy
└── .github/
    └── workflows/
        ├── daily-sync.yml                                      # 02:00 UTC Thứ 2-7
        └── weekend-sync.yml                                    # 02:00 UTC Chủ Nhật
```

---

## 8. Biến Môi Trường & Secrets

**Bắt buộc (5 keys chính):**
- `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `TMDB_API_READ_TOKEN`, `YOUTUBE_API_KEY`, `GEMINI_API_KEY`

**Tùy chọn mở rộng sản lượng Waterfall Search (thêm key nào tự bật nguồn đó):**
- `SERPAPI_API_KEY` (240 req/tháng free, không cần thẻ)
- `EXA_API_KEY` (~1.950 req/tháng free, không cần thẻ)
- `TAVILY_API_KEY` (960 req/tháng free, không cần thẻ)
- `BRAVE_API_KEY` (950 req/tháng free, cần thẻ)
- `SERPER_API_KEY` (2.450 req lifetime free, không cần thẻ)