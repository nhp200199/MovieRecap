import type {
  CollectorConfig,
  MovieRecapResponse,
  PopularTopRatedCursorState,
  QuotaBucket,
  RankedVideoRecord,
  RecapLanguage,
  SearchProviderName,
  WeekendRecent10yCursorState,
} from "./types.ts";

export class SupabaseAdminClient {
  private readonly restUrl: string;
  private readonly serviceKey: string;

  constructor(config: Pick<CollectorConfig, "supabaseUrl" | "supabaseServiceRoleKey">) {
    this.restUrl = `${config.supabaseUrl}/rest/v1`;
    this.serviceKey = config.supabaseServiceRoleKey;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      apikey: this.serviceKey,
      Authorization: `Bearer ${this.serviceKey}`,
      "Content-Type": "application/json",
      ...extra,
    };
  }

  async rpc<T>(fnName: string, params: Record<string, unknown>): Promise<T> {
    const res = await fetch(`${this.restUrl}/rpc/${fnName}`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(params),
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Supabase RPC ${fnName} failed (${res.status}): ${errText.slice(0, 300)}`);
    }

    return (await res.json()) as T;
  }

  async getMovieRecap(tmdbId: number): Promise<MovieRecapResponse> {
    return await this.rpc<MovieRecapResponse>("get_movie_recap", { p_tmdb_id: tmdbId });
  }

  async getExistingStatus(tmdbId: number): Promise<string | null> {
    const res = await fetch(
      `${this.restUrl}/movie_recap_status?tmdb_id=eq.${tmdbId}&select=status`,
      { headers: this.headers() },
    );
    if (!res.ok) return null;
    const rows = (await res.json()) as Array<{ status: string }>;
    return rows[0]?.status ?? null;
  }

  async tryAcquireSearchLock(
    tmdbId: number,
    lockSeconds = 25,
    force = false,
  ): Promise<"already_ready" | "skip_retry_not_due" | "locked_by_other" | "acquired"> {
    return await this.rpc("try_acquire_movie_search_lock", {
      p_tmdb_id: tmdbId,
      p_lock_seconds: lockSeconds,
      p_force: force,
    });
  }

  async rollbackSearchLock(tmdbId: number, previousStatus: string | null): Promise<void> {
    if (!previousStatus) {
      await fetch(
        `${this.restUrl}/movie_recap_status?tmdb_id=eq.${tmdbId}&status=eq.searching`,
        {
          method: "DELETE",
          headers: this.headers(),
        },
      );
      return;
    }

    await fetch(`${this.restUrl}/movie_recap_status?tmdb_id=eq.${tmdbId}`, {
      method: "PATCH",
      headers: this.headers(),
      body: JSON.stringify({
        status: previousStatus,
        locked_until: null,
        updated_at: new Date().toISOString(),
      }),
    });
  }

  async tryConsumeQuota(
    bucket: QuotaBucket,
    units: number,
    bucketLimit: number,
    totalLimit: number,
  ): Promise<boolean> {
    return await this.rpc<boolean>("try_consume_youtube_quota", {
      p_bucket: bucket,
      p_units: units,
      p_bucket_limit: bucketLimit,
      p_total_limit: totalLimit,
    });
  }

  async tryConsumeSearchProviderQuota(
    provider: Exclude<SearchProviderName, "youtube">,
    dailyLimit: number,
    monthlyLimit: number,
    lifetimeLimit = 0,
  ): Promise<boolean> {
    return await this.rpc<boolean>("try_consume_search_provider_quota", {
      p_provider: provider,
      p_daily_limit: dailyLimit,
      p_monthly_limit: monthlyLimit,
      p_lifetime_limit: lifetimeLimit,
    });
  }

  async saveMovieRecapResult(params: {
    tmdbId: number;
    titleVi: string | null;
    originalTitle: string | null;
    releaseDate: string | null;
    status: "ready" | "not_found" | "queued";
    resolvedLanguage: RecapLanguage | null;
    nextRetryAt: string | null;
    incrementAttempt: boolean;
    videos: RankedVideoRecord[];
  }): Promise<MovieRecapResponse> {
    return await this.rpc<MovieRecapResponse>("save_movie_recap_result", {
      p_tmdb_id: params.tmdbId,
      p_title_vi: params.titleVi,
      p_original_title: params.originalTitle,
      p_release_date: params.releaseDate,
      p_status: params.status,
      p_resolved_language: params.resolvedLanguage,
      p_next_retry_at: params.nextRetryAt,
      p_increment_attempt: params.incrementAttempt,
      p_videos: params.videos,
    });
  }

  async getQueuedMovieIds(limit = 100): Promise<number[]> {
    const res = await fetch(
      `${this.restUrl}/movie_recap_status?status=eq.queued&select=tmdb_id&order=updated_at.asc&limit=${limit}`,
      { headers: this.headers() },
    );
    if (!res.ok) {
      throw new Error(`Failed to fetch queued movies (${res.status})`);
    }
    const rows = (await res.json()) as Array<{ tmdb_id: number }>;
    return rows.map((r) => r.tmdb_id);
  }

  async filterUnindexedMovieIds(candidateIds: number[]): Promise<number[]> {
    if (candidateIds.length === 0) return [];
    const existing = new Set<number>();

    for (let i = 0; i < candidateIds.length; i += 100) {
      const slice = candidateIds.slice(i, i + 100);
      const res = await fetch(
        `${this.restUrl}/movie_recap_status?tmdb_id=in.(${slice.join(",")})&select=tmdb_id`,
        { headers: this.headers() },
      );
      if (!res.ok) {
        throw new Error(`Failed to filter unindexed movies (${res.status})`);
      }
      const rows = (await res.json()) as Array<{ tmdb_id: number }>;
      for (const row of rows) existing.add(row.tmdb_id);
    }

    return candidateIds.filter((id) => !existing.has(id));
  }

  async getDueRetryMovieIds(limit = 5): Promise<number[]> {
    const nowIso = encodeURIComponent(new Date().toISOString());
    const res = await fetch(
      `${this.restUrl}/movie_recap_status?status=eq.not_found&next_retry_at=lte.${nowIso}&select=tmdb_id&order=release_date.desc.nullslast,next_retry_at.asc&limit=${limit}`,
      { headers: this.headers() },
    );
    if (!res.ok) {
      throw new Error(`Failed to fetch due retry movies (${res.status})`);
    }
    const rows = (await res.json()) as Array<{ tmdb_id: number }>;
    return rows.map((r) => r.tmdb_id);
  }

  async getPopularTopRatedCursor(): Promise<PopularTopRatedCursorState> {
    const res = await fetch(
      `${this.restUrl}/tmdb_crawl_cursor?cursor_key=eq.popular_top_rated&select=state`,
      { headers: this.headers() },
    );
    if (!res.ok) {
      throw new Error(`Failed to read popular_top_rated cursor (${res.status})`);
    }
    const rows = (await res.json()) as Array<{ state?: Partial<PopularTopRatedCursorState> }>;
    const raw = rows[0]?.state;
    if (raw && (raw.active_feed === "popular" || raw.active_feed === "top_rated")) {
      return {
        active_feed: raw.active_feed,
        popular_page: Number.isInteger(raw.popular_page) && (raw.popular_page as number) >= 1 ? (raw.popular_page as number) : 1,
        top_rated_page: Number.isInteger(raw.top_rated_page) && (raw.top_rated_page as number) >= 1 ? (raw.top_rated_page as number) : 1,
      };
    }

    const fallback: PopularTopRatedCursorState = {
      active_feed: "popular",
      popular_page: 1,
      top_rated_page: 1,
    };
    await this.savePopularTopRatedCursor(fallback);
    return fallback;
  }

  async savePopularTopRatedCursor(state: PopularTopRatedCursorState): Promise<void> {
    const activePage = state.active_feed === "popular" ? state.popular_page : state.top_rated_page;
    const res = await fetch(`${this.restUrl}/tmdb_crawl_cursor`, {
      method: "POST",
      headers: this.headers({ Prefer: "resolution=merge-duplicates" }),
      body: JSON.stringify({
        cursor_key: "popular_top_rated",
        current_year: new Date().getUTCFullYear(),
        current_page: Math.max(1, Math.min(500, activePage)),
        min_year: 1990,
        state,
        updated_at: new Date().toISOString(),
      }),
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Failed to save popular_top_rated cursor (${res.status}): ${errText.slice(0, 200)}`);
    }
  }

  async getWeekendRecent10yCursor(): Promise<WeekendRecent10yCursorState> {
    const res = await fetch(
      `${this.restUrl}/tmdb_crawl_cursor?cursor_key=eq.weekend_recent_10y&select=current_page,state`,
      { headers: this.headers() },
    );
    if (!res.ok) {
      throw new Error(`Failed to read weekend_recent_10y cursor (${res.status})`);
    }
    const rows = (await res.json()) as Array<{
      current_page?: number;
      state?: Partial<WeekendRecent10yCursorState>;
    }>;
    const page = rows[0]?.state?.page ?? rows[0]?.current_page;
    if (Number.isInteger(page) && (page as number) >= 1) {
      return { page: page as number };
    }

    const fallback: WeekendRecent10yCursorState = { page: 1 };
    await this.saveWeekendRecent10yCursor(fallback);
    return fallback;
  }

  async saveWeekendRecent10yCursor(state: WeekendRecent10yCursorState): Promise<void> {
    const safePage = Math.max(1, Math.min(500, state.page));
    const currentYear = new Date().getUTCFullYear();
    const res = await fetch(`${this.restUrl}/tmdb_crawl_cursor`, {
      method: "POST",
      headers: this.headers({ Prefer: "resolution=merge-duplicates" }),
      body: JSON.stringify({
        cursor_key: "weekend_recent_10y",
        current_year: currentYear,
        current_page: safePage,
        min_year: currentYear - 10,
        state: { page: safePage },
        updated_at: new Date().toISOString(),
      }),
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Failed to save weekend_recent_10y cursor (${res.status}): ${errText.slice(0, 200)}`);
    }
  }
}