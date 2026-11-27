-- ============================================================================
-- AV-Movie Recap Collector Schema (Supabase PostgreSQL)
-- ============================================================================

-- 1. Bảng quản lý trạng thái thu thập của từng bộ phim TMDB (1 dòng / phim)
CREATE TABLE IF NOT EXISTS public.movie_recap_status (
    tmdb_id             INTEGER PRIMARY KEY CHECK (tmdb_id > 0),
    title_vi            TEXT,
    original_title      TEXT,
    release_date        DATE,
    status              TEXT NOT NULL CHECK (status IN ('ready', 'not_found', 'queued', 'searching')),
    resolved_language   TEXT CHECK (resolved_language IN ('vi', 'en')),
    video_count         SMALLINT NOT NULL DEFAULT 0 CHECK (video_count BETWEEN 0 AND 3),
    search_attempts     SMALLINT NOT NULL DEFAULT 0,
    last_searched_at    TIMESTAMPTZ,
    next_retry_at       TIMESTAMPTZ,
    locked_until        TIMESTAMPTZ,
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_recap_status_queue
    ON public.movie_recap_status (status, next_retry_at);

-- 2. Bảng lưu danh sách tối đa Top 3 video tóm tắt cho mỗi bộ phim
CREATE TABLE IF NOT EXISTS public.movie_recap_videos (
    id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    tmdb_id             INTEGER NOT NULL REFERENCES public.movie_recap_status(tmdb_id) ON DELETE CASCADE,
    rank                SMALLINT NOT NULL CHECK (rank BETWEEN 1 AND 3),
    youtube_video_id    TEXT NOT NULL,
    youtube_url         TEXT GENERATED ALWAYS AS ('https://www.youtube.com/watch?v=' || youtube_video_id) STORED,
    title               TEXT NOT NULL,
    channel_title       TEXT NOT NULL,
    thumbnail_url       TEXT NOT NULL,
    duration_seconds    INTEGER NOT NULL CHECK (duration_seconds BETWEEN 360 AND 2400),
    language            TEXT NOT NULL CHECK (language IN ('vi', 'en')),
    view_count          BIGINT NOT NULL DEFAULT 0,
    comment_count       BIGINT NOT NULL DEFAULT 0,
    is_embeddable       BOOLEAN NOT NULL DEFAULT TRUE,
    match_confidence    SMALLINT NOT NULL CHECK (match_confidence BETWEEN 0 AND 100),
    final_score         NUMERIC(5,2) NOT NULL,
    ai_reason           TEXT,
    published_at        TIMESTAMPTZ,
    last_verified_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tmdb_id, youtube_video_id),
    UNIQUE (tmdb_id, rank)
);

CREATE INDEX IF NOT EXISTS idx_recap_videos_tmdb_rank
    ON public.movie_recap_videos (tmdb_id, rank);

-- 3. Bảng đếm Quota YouTube hàng ngày theo múi giờ Google (America/Los_Angeles)
CREATE TABLE IF NOT EXISTS public.youtube_quota_daily (
    quota_date          DATE PRIMARY KEY DEFAULT (NOW() AT TIME ZONE 'America/Los_Angeles')::DATE,
    ondemand_units      INTEGER NOT NULL DEFAULT 0,
    batch_units         INTEGER NOT NULL DEFAULT 0,
    maintenance_units   INTEGER NOT NULL DEFAULT 0,
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. Bảng lưu con trỏ phân trang để đào sâu kho phim TMDB qua từng ngày (Deep Backfill)
CREATE TABLE IF NOT EXISTS public.tmdb_crawl_cursor (
    cursor_key          TEXT PRIMARY KEY DEFAULT 'discover_by_year',
    current_year        SMALLINT NOT NULL,
    current_page        SMALLINT NOT NULL DEFAULT 1 CHECK (current_page BETWEEN 1 AND 500),
    min_year            SMALLINT NOT NULL DEFAULT 1990,
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.tmdb_crawl_cursor (cursor_key, current_year, current_page, min_year)
VALUES ('discover_by_year', EXTRACT(YEAR FROM CURRENT_DATE)::SMALLINT, 1, 1990)
ON CONFLICT (cursor_key) DO NOTHING;

-- 5. Hàm đọc chuẩn hóa cho App (Đảm bảo Bước 1 và Bước 2 trả về CÙNG MỘT cấu trúc JSON Object 100%)
CREATE OR REPLACE FUNCTION public.get_movie_recap(p_tmdb_id INTEGER)
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
    SELECT COALESCE(
        (
            SELECT jsonb_build_object(
                'tmdb_id', s.tmdb_id,
                'status', s.status,
                'resolved_language', s.resolved_language,
                'next_retry_at', s.next_retry_at,
                'videos', COALESCE(
                    (
                        SELECT jsonb_agg(
                            jsonb_build_object(
                                'rank', v.rank,
                                'youtube_video_id', v.youtube_video_id,
                                'youtube_url', v.youtube_url,
                                'title', v.title,
                                'channel_title', v.channel_title,
                                'thumbnail_url', v.thumbnail_url,
                                'duration_seconds', v.duration_seconds,
                                'language', v.language,
                                'view_count', v.view_count,
                                'comment_count', v.comment_count,
                                'is_embeddable', v.is_embeddable
                            ) ORDER BY v.rank ASC
                        )
                        FROM public.movie_recap_videos v
                        WHERE v.tmdb_id = s.tmdb_id
                    ),
                    '[]'::jsonb
                )
            )
            FROM public.movie_recap_status s
            WHERE s.tmdb_id = p_tmdb_id
        ),
        jsonb_build_object(
            'tmdb_id', p_tmdb_id,
            'status', 'unindexed',
            'resolved_language', NULL,
            'next_retry_at', NULL,
            'videos', '[]'::jsonb
        )
    );
$$;

-- 6. Hàm RPC cấp phát Quota nguyên tử (tránh vượt trần khi nhiều request gọi cùng lúc)
CREATE OR REPLACE FUNCTION public.try_consume_youtube_quota(
    p_bucket       TEXT,
    p_units        INTEGER,
    p_bucket_limit INTEGER,
    p_total_limit  INTEGER DEFAULT 9600
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_today DATE := (NOW() AT TIME ZONE 'America/Los_Angeles')::DATE;
    v_row   public.youtube_quota_daily%ROWTYPE;
BEGIN
    INSERT INTO public.youtube_quota_daily (quota_date)
    VALUES (v_today)
    ON CONFLICT (quota_date) DO NOTHING;

    SELECT * INTO v_row
    FROM public.youtube_quota_daily
    WHERE quota_date = v_today
    FOR UPDATE;

    IF (v_row.ondemand_units + v_row.batch_units + v_row.maintenance_units + p_units) > p_total_limit THEN
        RETURN FALSE;
    END IF;

    IF p_bucket = 'ondemand' AND (v_row.ondemand_units + p_units) <= p_bucket_limit THEN
        UPDATE public.youtube_quota_daily
        SET ondemand_units = ondemand_units + p_units, updated_at = NOW()
        WHERE quota_date = v_today;
        RETURN TRUE;
    ELSIF p_bucket = 'batch' AND (v_row.batch_units + p_units) <= p_bucket_limit THEN
        UPDATE public.youtube_quota_daily
        SET batch_units = batch_units + p_units, updated_at = NOW()
        WHERE quota_date = v_today;
        RETURN TRUE;
    ELSIF p_bucket = 'maintenance' AND (v_row.maintenance_units + p_units) <= p_bucket_limit THEN
        UPDATE public.youtube_quota_daily
        SET maintenance_units = maintenance_units + p_units, updated_at = NOW()
        WHERE quota_date = v_today;
        RETURN TRUE;
    END IF;

    RETURN FALSE;
END;
$$;

-- 7. Hàm RPC chiếm khóa tìm kiếm phim nguyên tử (chống gọi trùng khi nhiều user bấm cùng lúc)
CREATE OR REPLACE FUNCTION public.try_acquire_movie_search_lock(
    p_tmdb_id      INTEGER,
    p_lock_seconds INTEGER DEFAULT 25,
    p_force        BOOLEAN DEFAULT FALSE
) RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_existing public.movie_recap_status%ROWTYPE;
BEGIN
    SELECT * INTO v_existing
    FROM public.movie_recap_status
    WHERE tmdb_id = p_tmdb_id
    FOR UPDATE;

    IF FOUND THEN
        IF NOT p_force AND v_existing.status = 'ready' THEN
            RETURN 'already_ready';
        END IF;

        IF NOT p_force AND v_existing.status = 'not_found'
           AND v_existing.next_retry_at IS NOT NULL
           AND v_existing.next_retry_at > NOW() THEN
            RETURN 'skip_retry_not_due';
        END IF;

        IF v_existing.status = 'searching'
           AND v_existing.locked_until IS NOT NULL
           AND v_existing.locked_until > NOW() THEN
            RETURN 'locked_by_other';
        END IF;

        UPDATE public.movie_recap_status
        SET status = 'searching',
            locked_until = NOW() + make_interval(secs => p_lock_seconds),
            updated_at = NOW()
        WHERE tmdb_id = p_tmdb_id;

        RETURN 'acquired';
    ELSE
        INSERT INTO public.movie_recap_status (tmdb_id, status, locked_until, updated_at)
        VALUES (p_tmdb_id, 'searching', NOW() + make_interval(secs => p_lock_seconds), NOW());

        RETURN 'acquired';
    END IF;
END;
$$;

-- 8. Hàm RPC lưu trọn gói trạng thái phim + Top 3 video trong 1 transaction nguyên tử
CREATE OR REPLACE FUNCTION public.save_movie_recap_result(
    p_tmdb_id           INTEGER,
    p_title_vi          TEXT,
    p_original_title    TEXT,
    p_release_date      DATE,
    p_status            TEXT,
    p_resolved_language TEXT,
    p_next_retry_at     TIMESTAMPTZ,
    p_increment_attempt BOOLEAN,
    p_videos            JSONB DEFAULT '[]'::jsonb
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_video_count SMALLINT := COALESCE(jsonb_array_length(p_videos), 0)::SMALLINT;
BEGIN
    INSERT INTO public.movie_recap_status (
        tmdb_id,
        title_vi,
        original_title,
        release_date,
        status,
        resolved_language,
        video_count,
        search_attempts,
        last_searched_at,
        next_retry_at,
        locked_until,
        updated_at
    ) VALUES (
        p_tmdb_id,
        p_title_vi,
        p_original_title,
        p_release_date,
        p_status,
        p_resolved_language,
        v_video_count,
        CASE WHEN p_increment_attempt THEN 1 ELSE 0 END,
        CASE WHEN p_increment_attempt THEN NOW() ELSE NULL END,
        p_next_retry_at,
        NULL,
        NOW()
    )
    ON CONFLICT (tmdb_id) DO UPDATE SET
        title_vi          = COALESCE(EXCLUDED.title_vi, public.movie_recap_status.title_vi),
        original_title    = COALESCE(EXCLUDED.original_title, public.movie_recap_status.original_title),
        release_date      = COALESCE(EXCLUDED.release_date, public.movie_recap_status.release_date),
        status            = EXCLUDED.status,
        resolved_language = EXCLUDED.resolved_language,
        video_count       = v_video_count,
        search_attempts   = public.movie_recap_status.search_attempts + (CASE WHEN p_increment_attempt THEN 1 ELSE 0 END),
        last_searched_at  = CASE WHEN p_increment_attempt THEN NOW() ELSE public.movie_recap_status.last_searched_at END,
        next_retry_at     = EXCLUDED.next_retry_at,
        locked_until      = NULL,
        updated_at        = NOW();

    DELETE FROM public.movie_recap_videos WHERE tmdb_id = p_tmdb_id;

    IF v_video_count > 0 THEN
        INSERT INTO public.movie_recap_videos (
            tmdb_id,
            rank,
            youtube_video_id,
            title,
            channel_title,
            thumbnail_url,
            duration_seconds,
            language,
            view_count,
            comment_count,
            is_embeddable,
            match_confidence,
            final_score,
            ai_reason,
            published_at,
            last_verified_at
        )
        SELECT
            p_tmdb_id,
            (item->>'rank')::SMALLINT,
            item->>'youtube_video_id',
            item->>'title',
            item->>'channel_title',
            item->>'thumbnail_url',
            (item->>'duration_seconds')::INTEGER,
            item->>'language',
            COALESCE((item->>'view_count')::BIGINT, 0),
            COALESCE((item->>'comment_count')::BIGINT, 0),
            COALESCE((item->>'is_embeddable')::BOOLEAN, TRUE),
            (item->>'match_confidence')::SMALLINT,
            (item->>'final_score')::NUMERIC(5,2),
            item->>'ai_reason',
            NULLIF(item->>'published_at', '')::TIMESTAMPTZ,
            NOW()
        FROM jsonb_array_elements(p_videos) AS item;
    END IF;

    RETURN public.get_movie_recap(p_tmdb_id);
END;
$$;

-- 9. Phân quyền Bảng, RPC & Row Level Security (RLS)
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT SELECT ON public.movie_recap_status, public.movie_recap_videos TO anon, authenticated;
GRANT ALL PRIVILEGES ON public.movie_recap_status, public.movie_recap_videos, public.youtube_quota_daily, public.tmdb_crawl_cursor TO service_role;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO service_role;

GRANT EXECUTE ON FUNCTION public.get_movie_recap(INTEGER) TO anon, authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.try_consume_youtube_quota(TEXT, INTEGER, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.try_consume_youtube_quota(TEXT, INTEGER, INTEGER, INTEGER) TO service_role;

REVOKE EXECUTE ON FUNCTION public.try_acquire_movie_search_lock(INTEGER, INTEGER, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.try_acquire_movie_search_lock(INTEGER, INTEGER, BOOLEAN) TO service_role;

REVOKE EXECUTE ON FUNCTION public.save_movie_recap_result(INTEGER, TEXT, TEXT, DATE, TEXT, TEXT, TIMESTAMPTZ, BOOLEAN, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_movie_recap_result(INTEGER, TEXT, TEXT, DATE, TEXT, TEXT, TIMESTAMPTZ, BOOLEAN, JSONB) TO service_role;

ALTER TABLE public.movie_recap_status ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.movie_recap_videos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.youtube_quota_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tmdb_crawl_cursor ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Allow public read status" ON public.movie_recap_status;
CREATE POLICY "Allow public read status"
    ON public.movie_recap_status FOR SELECT TO anon, authenticated USING (true);

DROP POLICY IF EXISTS "Allow public read videos" ON public.movie_recap_videos;
CREATE POLICY "Allow public read videos"
    ON public.movie_recap_videos FOR SELECT TO anon, authenticated USING (true);