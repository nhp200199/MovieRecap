import { verifyCandidatesWithGemini } from "./gemini-verifier.ts";
import { rankAndSelectTopVideos } from "./scorer.ts";
import { SupabaseAdminClient } from "./supabase-admin.ts";
import { fetchTmdbMovieProfile } from "./tmdb.ts";
import type {
  CollectorConfig,
  MovieRecapResponse,
  RankedVideoRecord,
  RecapLanguage,
  TmdbMovieProfile,
} from "./types.ts";
import { searchAndFilterYouTubeCandidates } from "./youtube.ts";

const YOUTUBE_SEARCH_AND_DETAILS_UNITS = 101;
const DAY_MS = 86_400_000;

export interface ResolvePipelineOutcome {
  response: MovieRecapResponse;
  quotaExhausted: boolean;
  unitsSpent: number;
}

export function computeNextRetryIso(releaseDate: string | null): string {
  const now = Date.now();
  if (!releaseDate) {
    return new Date(now + 30 * DAY_MS).toISOString();
  }

  const releaseMs = Date.parse(`${releaseDate}T00:00:00Z`);
  if (!Number.isFinite(releaseMs)) {
    return new Date(now + 30 * DAY_MS).toISOString();
  }

  if (releaseMs > now) {
    return new Date(releaseMs + 7 * DAY_MS).toISOString();
  }

  const ageDays = (now - releaseMs) / DAY_MS;
  if (ageDays <= 60) {
    return new Date(now + 7 * DAY_MS).toISOString();
  }
  if (ageDays <= 365) {
    return new Date(now + 30 * DAY_MS).toISOString();
  }
  return new Date(now + 90 * DAY_MS).toISOString();
}

async function waitForConcurrentSearchResult(
  db: SupabaseAdminClient,
  tmdbId: number,
): Promise<MovieRecapResponse> {
  for (let i = 0; i < 4; i++) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const current = await db.getMovieRecap(tmdbId);
    if (current.status !== "searching") {
      return current;
    }
  }
  return await db.getMovieRecap(tmdbId);
}

async function trySearchLanguage(
  db: SupabaseAdminClient,
  profile: TmdbMovieProfile,
  lang: RecapLanguage,
  mode: "ondemand" | "batch",
  config: CollectorConfig,
): Promise<{ videos: RankedVideoRecord[]; quotaAllowed: boolean; unitsSpent: number }> {
  const bucketLimit =
    mode === "ondemand" ? config.ondemandQuotaLimit : config.batchQuotaLimit;

  const quotaOk = await db.tryConsumeQuota(
    mode,
    YOUTUBE_SEARCH_AND_DETAILS_UNITS,
    bucketLimit,
    config.totalDailyQuotaLimit,
  );

  if (!quotaOk) {
    return { videos: [], quotaAllowed: false, unitsSpent: 0 };
  }

  const { candidates, query } = await searchAndFilterYouTubeCandidates(
    profile,
    lang,
    config.youtubeApiKey,
  );
  console.log(
    `[Pipeline] YouTube (${lang}) query="${query}" -> ${candidates.length} candidates after hard filter (6-40m)`,
  );

  if (candidates.length === 0) {
    return { videos: [], quotaAllowed: true, unitsSpent: YOUTUBE_SEARCH_AND_DETAILS_UNITS };
  }

  const assessments = await verifyCandidatesWithGemini(
    profile,
    candidates,
    lang,
    config.geminiApiKey,
    config.geminiModel,
  );
  console.log(
    `[Pipeline] Gemini (${lang}) verified ${assessments.size}/${candidates.length} candidates`,
  );

  const ranked = rankAndSelectTopVideos(candidates, assessments, lang);
  return {
    videos: ranked,
    quotaAllowed: true,
    unitsSpent: YOUTUBE_SEARCH_AND_DETAILS_UNITS,
  };
}

export async function resolveMovieRecapPipeline(
  tmdbId: number,
  mode: "ondemand" | "batch",
  config: CollectorConfig,
  options?: { force?: boolean },
): Promise<ResolvePipelineOutcome> {
  const db = new SupabaseAdminClient(config);
  const force = options?.force ?? false;

  const previousStatus = await db.getExistingStatus(tmdbId);
  const lockState = await db.tryAcquireSearchLock(tmdbId, 25, force);

  if (lockState === "already_ready" || lockState === "skip_retry_not_due") {
    const existing = await db.getMovieRecap(tmdbId);
    return { response: existing, quotaExhausted: false, unitsSpent: 0 };
  }

  if (lockState === "locked_by_other") {
    const shared = await waitForConcurrentSearchResult(db, tmdbId);
    return { response: shared, quotaExhausted: false, unitsSpent: 0 };
  }

  let totalUnitsSpent = 0;

  try {
    const tmdbResult = await fetchTmdbMovieProfile(tmdbId, config.tmdbToken);

    if (tmdbResult.kind === "not_found") {
      const saved = await db.saveMovieRecapResult({
        tmdbId,
        titleVi: null,
        originalTitle: null,
        releaseDate: null,
        status: "not_found",
        resolvedLanguage: null,
        nextRetryAt: new Date(Date.now() + 90 * DAY_MS).toISOString(),
        incrementAttempt: false,
        videos: [],
      });
      return { response: saved, quotaExhausted: false, unitsSpent: 0 };
    }

    if (tmdbResult.kind === "unreleased") {
      const saved = await db.saveMovieRecapResult({
        tmdbId,
        titleVi: tmdbResult.titleVi,
        originalTitle: tmdbResult.originalTitle,
        releaseDate: tmdbResult.releaseDate,
        status: "not_found",
        resolvedLanguage: null,
        nextRetryAt: computeNextRetryIso(tmdbResult.releaseDate),
        incrementAttempt: false,
        videos: [],
      });
      return { response: saved, quotaExhausted: false, unitsSpent: 0 };
    }

    const { profile } = tmdbResult;
    console.log(
      `[Pipeline] TMDB loaded: id=${profile.tmdbId} | vi="${profile.titleVi}" | orig="${profile.originalTitle}" (${profile.releaseYear})`,
    );

    // Pha 1: Ưu tiên tìm Tiếng Việt
    const viAttempt = await trySearchLanguage(db, profile, "vi", mode, config);
    totalUnitsSpent += viAttempt.unitsSpent;

    if (!viAttempt.quotaAllowed) {
      if (mode === "ondemand") {
        const queued = await db.saveMovieRecapResult({
          tmdbId,
          titleVi: profile.titleVi,
          originalTitle: profile.originalTitle,
          releaseDate: profile.releaseDate,
          status: "queued",
          resolvedLanguage: null,
          nextRetryAt: null,
          incrementAttempt: false,
          videos: [],
        });
        return { response: queued, quotaExhausted: true, unitsSpent: 0 };
      }

      await db.rollbackSearchLock(tmdbId, previousStatus);
      const current = await db.getMovieRecap(tmdbId);
      return { response: current, quotaExhausted: true, unitsSpent: 0 };
    }

    if (viAttempt.videos.length > 0) {
      const saved = await db.saveMovieRecapResult({
        tmdbId,
        titleVi: profile.titleVi,
        originalTitle: profile.originalTitle,
        releaseDate: profile.releaseDate,
        status: "ready",
        resolvedLanguage: "vi",
        nextRetryAt: null,
        incrementAttempt: true,
        videos: viAttempt.videos,
      });
      return { response: saved, quotaExhausted: false, unitsSpent: totalUnitsSpent };
    }

    // Pha 2: Fallback tìm Tiếng Anh khi Tiếng Việt không có ứng viên đạt chuẩn
    const enAttempt = await trySearchLanguage(db, profile, "en", mode, config);
    totalUnitsSpent += enAttempt.unitsSpent;

    if (enAttempt.videos.length > 0) {
      const saved = await db.saveMovieRecapResult({
        tmdbId,
        titleVi: profile.titleVi,
        originalTitle: profile.originalTitle,
        releaseDate: profile.releaseDate,
        status: "ready",
        resolvedLanguage: "en",
        nextRetryAt: null,
        incrementAttempt: true,
        videos: enAttempt.videos,
      });
      return { response: saved, quotaExhausted: false, unitsSpent: totalUnitsSpent };
    }

    // Nếu cả VI không có và lúc chuyển sang EN vừa chạm trần quota -> lưu queued để quét nốt hôm sau
    if (!enAttempt.quotaAllowed) {
      const queued = await db.saveMovieRecapResult({
        tmdbId,
        titleVi: profile.titleVi,
        originalTitle: profile.originalTitle,
        releaseDate: profile.releaseDate,
        status: "queued",
        resolvedLanguage: null,
        nextRetryAt: null,
        incrementAttempt: true,
        videos: [],
      });
      return { response: queued, quotaExhausted: true, unitsSpent: totalUnitsSpent };
    }

    const notFound = await db.saveMovieRecapResult({
      tmdbId,
      titleVi: profile.titleVi,
      originalTitle: profile.originalTitle,
      releaseDate: profile.releaseDate,
      status: "not_found",
      resolvedLanguage: null,
      nextRetryAt: computeNextRetryIso(profile.releaseDate),
      incrementAttempt: true,
      videos: [],
    });

    return { response: notFound, quotaExhausted: false, unitsSpent: totalUnitsSpent };
  } catch (err) {
    await db.rollbackSearchLock(tmdbId, previousStatus);
    throw err;
  }
}