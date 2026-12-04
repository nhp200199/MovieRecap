-- ============================================================================
-- AV-Movie Recap Collector v2 Migration
-- - Bilingual VI + EN (max 6 videos/movie: 2 recap + 1 review per language)
-- - Duration range expanded to 3 - 60 minutes (180s - 3600s)
-- - content_type ('recap' | 'review') on movie_recap_videos
-- - JSONB crawl cursor state for Popular/Top Rated + Weekend 10Y
-- - Multi-provider search quota tracking (SerpApi, Exa, Tavily, Brave, Serper)
-- - Reset ONLY not_found movies for re-crawl; keep all existing ready movies
-- ============================================================================

-- 1. Mở rộng ràng buộc số lượng video trên movie_recap_status (0..6)
ALTER TABLE public.movie_recap_status
    DROP CONSTRAINT IF EXISTS movie_recap_status_video_count_check;

ALTER TABLE public.movie_recap_status
    ADD CONSTRAINT movie_recap_status_video_count_check
    CHECK (video_count BETWEEN 0 AND 6);

-- 2. Mở rộng ràng buộc rank (1..6), thời lượng (180..3600s) và thêm content_type trên movie_recap_videos
ALTER TABLE public.movie_recap_videos
    DROP CONSTRAINT IF EXISTS movie_recap_videos_rank_check;

ALTER TABLE public.movie_recap_videos
    ADD CONSTRAINT movie_recap_videos_rank_check
    CHECK (rank BETWEEN 1 AND 6);

ALTER TABLE public.movie_recap_videos
    DROP CONSTRAINT IF EXISTS movie_recap_videos_duration_seconds_check;

ALTER TABLE public.movie_recap_videos
    ADD CONSTRAINT movie_recap_videos_duration_seconds_check
    CHECK (duration_seconds BETWEEN 180 AND 3600);

ALTER TABLE public.movie_recap_videos
    ADD COLUMN IF NOT EXISTS content_type TEXT NOT NULL DEFAULT 'recap';

ALTER TABLE public.movie_recap_videos
    DROP CONSTRAINT IF EXISTS movie_recap_videos_content_type_check;

ALTER TABLE public.movie_recap_videos
    ADD CONSTRAINT movie_recap_videos_content_type_check
    CHECK (content_type IN ('recap', 'review'));

-- 3. Mở rộng tmdb_crawl_cursor hỗ trợ lưu trạng thái linh hoạt (Popular/Top Rated & Weekend 10Y)
ALTER TABLE public.tmdb_crawl_cursor
    ADD COLUMN IF NOT EXISTS state JSONB NOT NULL DEFAULT '{}'::jsonb;

INSERT INTO public.tmdb_crawl_cursor (cursor_key, current_year, current_page, min_year, state)
VALUES (
    'popular_top_rated',
    EXTRACT(YEAR FROM CURRENT_DATE)::SMALLINT,
    1,
    1990,
    '{"active_feed":"popular","popular_page":1,"top_rated_page":1}'::jsonb
)
ON CONFLICT (cursor_key) DO NOTHING;

INSERT INTO public.tmdb_crawl_cursor (cursor_key, current_year, current_page, min_year, state)
VALUES (
    'weekend_recent_10y',
    EXTRACT(YEAR FROM CURRENT_DATE)::SMALLINT,
    1,
    (EXTRACT(YEAR FROM CURRENT_DATE) - 10)::SMALLINT,
    '{"page":1}'::jsonb
)
ON CONFLICT (cursor_key) DO NOTHING;

-- 4. Bảng & RPC theo dõi trần cứng Quota cho các Search Provider bên thứ 3 (SerpApi, Exa, Tavily, Brave, Serper)
CREATE TABLE IF NOT EXISTS public.search_provider_quota (
    provider        TEXT NOT NULL,
    period_type     TEXT NOT NULL CHECK (period_type IN ('day', 'month', 'lifetime')),
    period_key      TEXT NOT NULL,
    used_count      INTEGER NOT NULL DEFAULT 0,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (provider, period_type, period_key)
);

CREATE OR REPLACE FUNCTION public.try_consume_search_provider_quota(
    p_provider       TEXT,
    p_daily_limit    INTEGER DEFAULT 0,
    p_monthly_limit  INTEGER DEFAULT 0,
    p_lifetime_limit INTEGER DEFAULT 0
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_day_key   TEXT := to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD');
    v_month_key TEXT := to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM');
    v_day_used  INTEGER := 0;
    v_mon_used  INTEGER := 0;
    v_life_used INTEGER := 0;
BEGIN
    IF p_daily_limit > 0 THEN
        INSERT INTO public.search_provider_quota (provider, period_type, period_key, used_count)
        VALUES (p_provider, 'day', v_day_key, 0)
        ON CONFLICT (provider, period_type, period_key) DO NOTHING;

        SELECT used_count INTO v_day_used
        FROM public.search_provider_quota
        WHERE provider = p_provider AND period_type = 'day' AND period_key = v_day_key
        FOR UPDATE;

        IF (v_day_used + 1) > p_daily_limit THEN
            RETURN FALSE;
        END IF;
    END IF;

    IF p_monthly_limit > 0 THEN
        INSERT INTO public.search_provider_quota (provider, period_type, period_key, used_count)
        VALUES (p_provider, 'month', v_month_key, 0)
        ON CONFLICT (provider, period_type, period_key) DO NOTHING;

        SELECT used_count INTO v_mon_used
        FROM public.search_provider_quota
        WHERE provider = p_provider AND period_type = 'month' AND period_key = v_month_key
        FOR UPDATE;

        IF (v_mon_used + 1) > p_monthly_limit THEN
            RETURN FALSE;
        END IF;
    END IF;

    IF p_lifetime_limit > 0 THEN
        INSERT INTO public.search_provider_quota (provider, period_type, period_key, used_count)
        VALUES (p_provider, 'lifetime', 'all', 0)
        ON CONFLICT (provider, period_type, period_key) DO NOTHING;

        SELECT used_count INTO v_life_used
        FROM public.search_provider_quota
        WHERE provider = p_provider AND period_type = 'lifetime' AND period_key = 'all'
        FOR UPDATE;

        IF (v_life_used + 1) > p_lifetime_limit THEN
            RETURN FALSE;
        END IF;
    END IF;

    IF p_daily_limit > 0 THEN
        UPDATE public.search_provider_quota
        SET used_count = used_count + 1, updated_at = NOW()
        WHERE provider = p_provider AND period_type = 'day' AND period_key = v_day_key;
    END IF;

    IF p_monthly_limit > 0 THEN
        UPDATE public.search_provider_quota
        SET used_count = used_count + 1, updated_at = NOW()
        WHERE provider = p_provider AND period_type = 'month' AND period_key = v_month_key;
    END IF;

    IF p_lifetime_limit > 0 THEN
        UPDATE public.search_provider_quota
        SET used_count = used_count + 1, updated_at = NOW()
        WHERE provider = p_provider AND period_type = 'lifetime' AND period_key = 'all';
    END IF;

    RETURN TRUE;
END;
$$;

-- 5. Cập nhật get_movie_recap: giữ nguyên top-level JSON (không thêm available_languages), thêm content_type trong videos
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
                                'content_type', v.content_type,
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

-- 6. Cập nhật save_movie_recap_result lưu thêm content_type cho tối đa 6 video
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
            content_type,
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
            COALESCE(NULLIF(item->>'content_type', ''), 'recap'),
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

-- 7. Phân quyền & RLS cho bảng quota provider mới
GRANT ALL PRIVILEGES ON public.search_provider_quota TO service_role;
REVOKE EXECUTE ON FUNCTION public.try_consume_search_provider_quota(TEXT, INTEGER, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.try_consume_search_provider_quota(TEXT, INTEGER, INTEGER, INTEGER) TO service_role;
ALTER TABLE public.search_provider_quota ENABLE ROW LEVEL SECURITY;

-- 8. Chỉ reset các phim đang not_found về hạn retry ngay hôm nay; giữ nguyên 100% các phim đã ready
UPDATE public.movie_recap_status
SET next_retry_at = NOW(),
    updated_at = NOW()
WHERE status = 'not_found';