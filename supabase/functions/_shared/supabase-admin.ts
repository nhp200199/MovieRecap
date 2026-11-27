import type {
  CollectorConfig,
  CrawlCursor,
  MovieRecapResponse,
  QuotaBucket,
  RankedVideoRecord,
  RecapLanguage,
} from "./types.ts";

export interface StoredVideoHealthRow {
  id: number;
  tmdb_id: number;
  rank: number;
  youtube_video_id: string;
  view_count: number;
  comment_count: number;
  is_embeddable: boolean;
  match_confidence: number;
}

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

  async getQueuedMovieIds(limit = 60): Promise<number[]> {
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

  async getDueRetryMovieIds(limit = 40): Promise<number[]> {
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

  async getCrawlCursor(): Promise<CrawlCursor> {
    const currentYear = new Date().getUTCFullYear();
    const res = await fetch(
      `${this.restUrl}/tmdb_crawl_cursor?cursor_key=eq.discover_by_year&select=cursor_key,current_year,current_page,min_year`,
      { headers: this.headers() },
    );
    if (!res.ok) {
      throw new Error(`Failed to read crawl cursor (${res.status})`);
    }
    const rows = (await res.json()) as CrawlCursor[];
    if (rows.length > 0) return rows[0];

    const fallback: CrawlCursor = {
      cursor_key: "discover_by_year",
      current_year: currentYear,
      current_page: 1,
      min_year: 1990,
    };
    await this.saveCrawlCursor(fallback.current_year, fallback.current_page, fallback.min_year);
    return fallback;
  }

  async saveCrawlCursor(year: number, page: number, minYear = 1990): Promise<void> {
    const res = await fetch(`${this.restUrl}/tmdb_crawl_cursor`, {
      method: "POST",
      headers: this.headers({ Prefer: "resolution=merge-duplicates" }),
      body: JSON.stringify({
        cursor_key: "discover_by_year",
        current_year: year,
        current_page: page,
        min_year: minYear,
        updated_at: new Date().toISOString(),
      }),
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Failed to save crawl cursor (${res.status}): ${errText.slice(0, 200)}`);
    }
  }

  async getAllRecapVideosForHealthcheck(): Promise<StoredVideoHealthRow[]> {
    const allRows: StoredVideoHealthRow[] = [];
    const pageSize = 1000;
    let offset = 0;

    while (true) {
      const res = await fetch(
        `${this.restUrl}/movie_recap_videos?select=id,tmdb_id,rank,youtube_video_id,view_count,comment_count,is_embeddable,match_confidence&order=tmdb_id.asc,rank.asc&limit=${pageSize}&offset=${offset}`,
        { headers: this.headers() },
      );
      if (!res.ok) {
        throw new Error(`Failed to list recap videos (${res.status})`);
      }
      const rows = (await res.json()) as StoredVideoHealthRow[];
      allRows.push(...rows);
      if (rows.length < pageSize) break;
      offset += pageSize;
    }

    return allRows;
  }

  async deleteVideoRowById(rowId: number): Promise<void> {
    const res = await fetch(`${this.restUrl}/movie_recap_videos?id=eq.${rowId}`, {
      method: "DELETE",
      headers: this.headers(),
    });
    if (!res.ok) {
      throw new Error(`Failed to delete dead video row ${rowId} (${res.status})`);
    }
  }

  async updateVideoRowById(
    rowId: number,
    patch: {
      rank: number;
      view_count: number;
      comment_count: number;
      is_embeddable: boolean;
      final_score: number;
    },
  ): Promise<void> {
    const res = await fetch(`${this.restUrl}/movie_recap_videos?id=eq.${rowId}`, {
      method: "PATCH",
      headers: this.headers(),
      body: JSON.stringify({
        ...patch,
        last_verified_at: new Date().toISOString(),
      }),
    });
    if (!res.ok) {
      throw new Error(`Failed to update video row ${rowId} (${res.status})`);
    }
  }

  async updateMovieAfterHealthcheck(tmdbId: number, remainingVideosCount: number): Promise<void> {
    const body =
      remainingVideosCount === 0
        ? {
            status: "queued",
            video_count: 0,
            resolved_language: null,
            updated_at: new Date().toISOString(),
          }
        : {
            video_count: remainingVideosCount,
            updated_at: new Date().toISOString(),
          };

    const res = await fetch(`${this.restUrl}/movie_recap_status?tmdb_id=eq.${tmdbId}`, {
      method: "PATCH",
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`Failed to update movie ${tmdbId} after healthcheck (${res.status})`);
    }
  }
}