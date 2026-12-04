import { exitProcess, loadCollectorConfig } from "../supabase/functions/_shared/env.ts";
import { resolveMovieRecapPipeline } from "../supabase/functions/_shared/pipeline.ts";
import { SupabaseAdminClient } from "../supabase/functions/_shared/supabase-admin.ts";
import {
  fetchTmdbFeedPage,
  fetchTmdbTopSimilarMovieIds,
} from "../supabase/functions/_shared/tmdb.ts";

interface TierStats {
  processed: number;
  ready: number;
  notFound: number;
  unitsSpent: number;
}

function emptyStats(): TierStats {
  return { processed: 0, ready: 0, notFound: 0, unitsSpent: 0 };
}

async function processSingleMovie(
  tierName: string,
  tmdbId: number,
  config: ReturnType<typeof loadCollectorConfig>,
  stats: TierStats,
  force = false,
): Promise<{ quotaExhausted: boolean }> {
  try {
    const outcome = await resolveMovieRecapPipeline(tmdbId, "batch", config, { force });
    stats.unitsSpent += outcome.unitsSpent;

    if (outcome.response.status === "ready") {
      stats.processed += 1;
      stats.ready += 1;
      const viCount = outcome.response.videos.filter((v) => v.language === "vi").length;
      const enCount = outcome.response.videos.filter((v) => v.language === "en").length;
      const providers = outcome.providersUsed.join("+") || "none";
      console.log(
        `[${tierName}] ✓ tmdb_id=${tmdbId} -> READY (vi=${viCount}, en=${enCount}, via=${providers}, yt=${outcome.unitsSpent}u)`,
      );
    } else if (!outcome.quotaExhausted) {
      stats.processed += 1;
      stats.notFound += 1;
      const providers = outcome.providersUsed.join("+") || "none";
      console.log(
        `[${tierName}] - tmdb_id=${tmdbId} -> ${outcome.response.status} (via=${providers}, yt=${outcome.unitsSpent}u)`,
      );
    }

    if (outcome.quotaExhausted) {
      console.log(`[${tierName}] All search quotas exhausted while handling tmdb_id=${tmdbId}. Stopping.`);
      return { quotaExhausted: true };
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[${tierName}] ✗ Failed tmdb_id=${tmdbId}: ${msg}`);
  }

  return { quotaExhausted: false };
}

async function processMovieList(
  tierName: string,
  movieIds: number[],
  config: ReturnType<typeof loadCollectorConfig>,
  force = false,
): Promise<{ stats: TierStats; quotaExhausted: boolean }> {
  const stats = emptyStats();
  for (const tmdbId of movieIds) {
    const { quotaExhausted } = await processSingleMovie(tierName, tmdbId, config, stats, force);
    if (quotaExhausted) {
      return { stats, quotaExhausted: true };
    }
  }
  return { stats, quotaExhausted: false };
}

async function runDailySync(): Promise<void> {
  try {
    const dns = await import("node:dns");
    dns.setDefaultResultOrder("ipv4first");
  } catch {
    // Ignore on non-Node runtimes
  }

  const config = loadCollectorConfig();
  const db = new SupabaseAdminClient(config);

  console.log("=== AV-Movie Recap Daily Sync (Mon-Sat) Started ===");
  let totalUnits = 0;

  // Ưu tiên 1: Các phim đang nằm trong hàng đợi queued (do tràn trần On-Demand)
  const queuedIds = await db.getQueuedMovieIds(100);
  console.log(`[Priority 1 - Queued] Found ${queuedIds.length} movies.`);
  const p1 = await processMovieList("P1:Queued", queuedIds, config, true);
  totalUnits += p1.stats.unitsSpent;
  if (p1.quotaExhausted) {
    console.log(`=== Daily Sync Finished (Quota Reached at P1). YouTube units: ${totalUnits} ===`);
    return;
  }

  // Ưu tiên 2: Tối đa 5 phim not_found đã đến hạn thử tìm lại mỗi ngày (tránh chiếm chỗ phim hot)
  const dueRetryIds = await db.getDueRetryMovieIds(5);
  console.log(`[Priority 2 - Retry Due (cap 5/day)] Found ${dueRetryIds.length} movies.`);
  const p2 = await processMovieList("P2:RetryDue", dueRetryIds, config, true);
  totalUnits += p2.stats.unitsSpent;
  if (p2.quotaExhausted) {
    console.log(`=== Daily Sync Finished (Quota Reached at P2). YouTube units: ${totalUnits} ===`);
    return;
  }

  // Ưu tiên 3: Xen kẽ từng page giữa Popular và Top Rated; mỗi item kèm Top 10 Similar (page 1, sort vote_count DESC)
  const cursor = await db.getPopularTopRatedCursor();
  console.log(
    `[Priority 3 - Popular/TopRated + Top 10 Similar] Resuming: active_feed=${cursor.active_feed}, popular_page=${cursor.popular_page}, top_rated_page=${cursor.top_rated_page}`,
  );

  let maxPagesPerRun = 20;
  const p3Stats = emptyStats();

  while (maxPagesPerRun > 0) {
    maxPagesPerRun -= 1;
    const feed = cursor.active_feed;
    const currentPage = feed === "popular" ? cursor.popular_page : cursor.top_rated_page;

    const { movieIds: pageMovieIds, totalPages } = await fetchTmdbFeedPage(
      config.tmdbToken,
      feed,
      currentPage,
    );
    const unindexedMainSet = new Set(await db.filterUnindexedMovieIds(pageMovieIds));

    console.log(
      `[P3:${feed}] Page ${currentPage}/${totalPages}: ${pageMovieIds.length} movies (${unindexedMainSet.size} unindexed).`,
    );

    for (const movieId of pageMovieIds) {
      // 1. Crawl item chính nếu chưa có trong DB
      if (unindexedMainSet.has(movieId)) {
        const { quotaExhausted } = await processSingleMovie(
          `P3:${feed}:p${currentPage}`,
          movieId,
          config,
          p3Stats,
          false,
        );
        if (quotaExhausted) {
          await db.savePopularTopRatedCursor(cursor);
          totalUnits += p3Stats.unitsSpent;
          console.log(
            `=== Daily Sync Finished (Quota Reached at ${feed} page=${currentPage}, movie=${movieId}). YouTube units: ${totalUnits} ===`,
          );
          return;
        }
      }

      // 2. Dù item chính đã crawl trước đó hay vừa crawl xong -> kiểm tra & crawl Top 10 similar (page 1) chưa có trong DB
      const topSimilarIds = await fetchTmdbTopSimilarMovieIds(config.tmdbToken, movieId, 10);
      const unindexedSimilarIds = await db.filterUnindexedMovieIds(topSimilarIds);

      if (unindexedSimilarIds.length > 0) {
        console.log(
          `[P3:${feed}:p${currentPage}] Movie ${movieId} -> ${unindexedSimilarIds.length}/${topSimilarIds.length} unindexed similar movies.`,
        );
      }

      for (const simId of unindexedSimilarIds) {
        const { quotaExhausted } = await processSingleMovie(
          `P3:similar(${movieId})`,
          simId,
          config,
          p3Stats,
          false,
        );
        if (quotaExhausted) {
          await db.savePopularTopRatedCursor(cursor);
          totalUnits += p3Stats.unitsSpent;
          console.log(
            `=== Daily Sync Finished (Quota Reached at ${feed} page=${currentPage}, similar=${simId} of ${movieId}). YouTube units: ${totalUnits} ===`,
          );
          return;
        }
      }
    }

    // Hoàn tất trọn vẹn 1 page của list hiện tại -> tăng trang list này và đảo sang list kia
    const nextPage = currentPage < totalPages ? currentPage + 1 : 1;
    if (feed === "popular") {
      cursor.popular_page = nextPage;
      cursor.active_feed = "top_rated";
    } else {
      cursor.top_rated_page = nextPage;
      cursor.active_feed = "popular";
    }
    await db.savePopularTopRatedCursor(cursor);
    console.log(
      `[P3] Finished ${feed} page ${currentPage}. Switching to ${cursor.active_feed} (popular_page=${cursor.popular_page}, top_rated_page=${cursor.top_rated_page}).`,
    );
  }

  totalUnits += p3Stats.unitsSpent;
  console.log(
    `=== Daily Sync Completed Cleanly. Processed=${p3Stats.processed}, Ready=${p3Stats.ready}, YouTube units=${totalUnits} ===`,
  );
}

runDailySync().catch((err) => {
  console.error("Fatal error in daily-sync:", err);
  exitProcess(1);
});