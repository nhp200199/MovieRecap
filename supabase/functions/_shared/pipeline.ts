import { verifyBilingualCandidatesWithGemini } from "./gemini-verifier.ts";
import { rankAndSelectBilingualVideos } from "./scorer.ts";
import { searchCandidatesWithWaterfall } from "./search-providers.ts";
import { SupabaseAdminClient } from "./supabase-admin.ts";
import { fetchTmdbMovieProfile } from "./tmdb.ts";
import type {
  CollectorConfig,
  MovieRecapResponse,
  RecapLanguage,
  SearchProviderName,
  YouTubeCandidate,
} from "./types.ts";

const DAY_MS = 86_400_000;

export interface ResolvePipelineOutcome {
  response: MovieRecapResponse;
  quotaExhausted: boolean;
  unitsSpent: number;
  providersUsed: SearchProviderName[];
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

function mergeUniqueCandidates(
  viCandidates: YouTubeCandidate[],
  enCandidates: YouTubeCandidate[],
): YouTubeCandidate[] {
  const seen = new Set<string>();
  const merged: YouTubeCandidate[] = [];
  for (const item of [...viCandidates, ...enCandidates]) {
    if (seen.has(item.videoId)) continue;
    seen.add(item.videoId);
    merged.push(item);
  }
  return merged;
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
  const lockState = await db.tryAcquireSearchLock(tmdbId, 30, force);

  if (lockState === "already_ready" || lockState === "skip_retry_not_due") {
    const existing = await db.getMovieRecap(tmdbId);
    return { response: existing, quotaExhausted: false, unitsSpent: 0, providersUsed: [] };
  }

  if (lockState === "locked_by_other") {
    const shared = await waitForConcurrentSearchResult(db, tmdbId);
    return { response: shared, quotaExhausted: false, unitsSpent: 0, providersUsed: [] };
  }

  let totalYoutubeUnits = 0;
  const providersUsed: SearchProviderName[] = [];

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
      return { response: saved, quotaExhausted: false, unitsSpent: 0, providersUsed };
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
      return { response: saved, quotaExhausted: false, unitsSpent: 0, providersUsed };
    }

    const { profile } = tmdbResult;
    console.log(
      `[Pipeline] TMDB loaded: id=${profile.tmdbId} | vi="${profile.titleVi}" | orig="${profile.originalTitle}" (${profile.releaseYear})`,
    );

    // Bước 2: Tìm ứng viên cho CẢ Tiếng Việt & Tiếng Anh qua chuỗi Waterfall
    // On-Demand chạy song song để đạt tốc độ 2-5s; Batch chạy tuần tự để kiểm soát quota gọn gàng
    let viSearch;
    let enSearch;
    if (mode === "ondemand") {
      [viSearch, enSearch] = await Promise.all([
        searchCandidatesWithWaterfall(db, profile, "vi", mode, config, 14),
        searchCandidatesWithWaterfall(db, profile, "en", mode, config, 14),
      ]);
    } else {
      viSearch = await searchCandidatesWithWaterfall(db, profile, "vi", mode, config, 14);
      enSearch = viSearch.quotaExhausted
        ? {
            candidates: [] as YouTubeCandidate[],
            providerUsed: null,
            query: "",
            quotaExhausted: true,
            youtubeUnitsSpent: 0,
          }
        : await searchCandidatesWithWaterfall(db, profile, "en", mode, config, 14);
    }

    totalYoutubeUnits += viSearch.youtubeUnitsSpent + enSearch.youtubeUnitsSpent;
    if (viSearch.providerUsed) providersUsed.push(viSearch.providerUsed);
    if (enSearch.providerUsed && !providersUsed.includes(enSearch.providerUsed)) {
      providersUsed.push(enSearch.providerUsed);
    }

    console.log(
      `[Pipeline] Search VI (${viSearch.providerUsed ?? "exhausted"}) -> ${viSearch.candidates.length} candidates | EN (${enSearch.providerUsed ?? "exhausted"}) -> ${enSearch.candidates.length} candidates`,
    );

    // Nếu cả 2 ngôn ngữ đều hết sạch quota ở mọi provider
    if (viSearch.quotaExhausted && enSearch.quotaExhausted) {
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
        return {
          response: queued,
          quotaExhausted: true,
          unitsSpent: totalYoutubeUnits,
          providersUsed,
        };
      }

      await db.rollbackSearchLock(tmdbId, previousStatus);
      const current = await db.getMovieRecap(tmdbId);
      return {
        response: current,
        quotaExhausted: true,
        unitsSpent: totalYoutubeUnits,
        providersUsed,
      };
    }

    // Bước 3 & 4: Gộp ứng viên VI + EN thành 1 request Gemini duy nhất (tiết kiệm 50% RPD/RPM)
    const mergedCandidates = mergeUniqueCandidates(viSearch.candidates, enSearch.candidates);
    const assessments =
      mergedCandidates.length > 0
        ? await verifyBilingualCandidatesWithGemini(
            profile,
            mergedCandidates,
            config.geminiApiKey,
            config.geminiModel,
          )
        : new Map();

    console.log(
      `[Pipeline] Gemini (merged VI+EN) verified ${assessments.size}/${mergedCandidates.length} candidates`,
    );

    // Bước 5: Chấm điểm & chọn tối đa VI (2 recap + 1 review) + EN (2 recap + 1 review)
    const rankedVideos = rankAndSelectBilingualVideos(mergedCandidates, assessments);
    const anyQuotaExhausted = viSearch.quotaExhausted || enSearch.quotaExhausted;

    if (rankedVideos.length > 0) {
      const hasVi = rankedVideos.some((v) => v.language === "vi");
      const resolvedLanguage: RecapLanguage = hasVi ? "vi" : "en";
      const saved = await db.saveMovieRecapResult({
        tmdbId,
        titleVi: profile.titleVi,
        originalTitle: profile.originalTitle,
        releaseDate: profile.releaseDate,
        status: "ready",
        resolvedLanguage,
        nextRetryAt: null,
        incrementAttempt: true,
        videos: rankedVideos,
      });
      return {
        response: saved,
        quotaExhausted: anyQuotaExhausted,
        unitsSpent: totalYoutubeUnits,
        providersUsed,
      };
    }

    // Không tìm được video ở ngôn ngữ đã chạy, trong khi ngôn ngữ còn lại bị cạn quota giữa chừng
    if (anyQuotaExhausted) {
      if (mode === "batch") {
        await db.rollbackSearchLock(tmdbId, previousStatus);
        const current = await db.getMovieRecap(tmdbId);
        return {
          response: current,
          quotaExhausted: true,
          unitsSpent: totalYoutubeUnits,
          providersUsed,
        };
      }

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
      return {
        response: queued,
        quotaExhausted: true,
        unitsSpent: totalYoutubeUnits,
        providersUsed,
      };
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

    return {
      response: notFound,
      quotaExhausted: false,
      unitsSpent: totalYoutubeUnits,
      providersUsed,
    };
  } catch (err) {
    await db.rollbackSearchLock(tmdbId, previousStatus);
    throw err;
  }
}