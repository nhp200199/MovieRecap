import { exitProcess, loadCollectorConfig } from "../supabase/functions/_shared/env.ts";
import { resolveMovieRecapPipeline } from "../supabase/functions/_shared/pipeline.ts";
import { SupabaseAdminClient } from "../supabase/functions/_shared/supabase-admin.ts";
import {
  fetchTmdbDiscoverByYearPage,
  fetchTmdbHotMovieIds,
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

async function processMovieList(
  tierName: string,
  movieIds: number[],
  config: ReturnType<typeof loadCollectorConfig>,
  force = false,
): Promise<{ stats: TierStats; quotaExhausted: boolean }> {
  const stats = emptyStats();

  for (const tmdbId of movieIds) {
    try {
      const outcome = await resolveMovieRecapPipeline(tmdbId, "batch", config, { force });
      if (outcome.quotaExhausted) {
        console.log(`[${tierName}] Batch quota reached while handling tmdb_id=${tmdbId}. Stopping.`);
        stats.unitsSpent += outcome.unitsSpent;
        return { stats, quotaExhausted: true };
      }

      stats.processed += 1;
      stats.unitsSpent += outcome.unitsSpent;
      if (outcome.response.status === "ready") {
        stats.ready += 1;
        console.log(
          `[${tierName}] ✓ tmdb_id=${tmdbId} -> READY (${outcome.response.resolved_language}, ${outcome.response.videos.length} videos, ${outcome.unitsSpent}u)`,
        );
      } else {
        stats.notFound += 1;
        console.log(
          `[${tierName}] - tmdb_id=${tmdbId} -> ${outcome.response.status} (${outcome.unitsSpent}u)`,
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[${tierName}] ✗ Failed tmdb_id=${tmdbId}: ${msg}`);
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

  console.log("=== AV-Movie Recap Daily Sync Started ===");
  let totalUnits = 0;

  // Ưu tiên 1: Các phim đang nằm trong hàng đợi queued (do cạn trần On-Demand hoặc mất hết link chết)
  const queuedIds = await db.getQueuedMovieIds(100);
  console.log(`[Priority 1 - Queued] Found ${queuedIds.length} movies.`);
  const p1 = await processMovieList("P1:Queued", queuedIds, config, true);
  totalUnits += p1.stats.unitsSpent;
  if (p1.quotaExhausted) {
    console.log(`=== Daily Sync Finished (Quota Reached at P1). Units spent: ${totalUnits} ===`);
    return;
  }

  // Ưu tiên 2: Các danh sách phim Hot biến động hàng ngày trên TMDB
  const hotCandidates = await fetchTmdbHotMovieIds(config.tmdbToken, 3);
  const unindexedHotIds = await db.filterUnindexedMovieIds(hotCandidates);
  console.log(
    `[Priority 2 - Fresh Hot] ${unindexedHotIds.length} unindexed out of ${hotCandidates.length} hot movies.`,
  );
  const p2 = await processMovieList("P2:FreshHot", unindexedHotIds, config, false);
  totalUnits += p2.stats.unitsSpent;
  if (p2.quotaExhausted) {
    console.log(`=== Daily Sync Finished (Quota Reached at P2). Units spent: ${totalUnits} ===`);
    return;
  }

  // Ưu tiên 3: Các phim not_found đã đến hạn thử tìm lại (ưu tiên phim mới ra rạp trước)
  const dueRetryIds = await db.getDueRetryMovieIds(80);
  console.log(`[Priority 3 - Retry Due] Found ${dueRetryIds.length} movies due for retry.`);
  const p3 = await processMovieList("P3:RetryDue", dueRetryIds, config, true);
  totalUnits += p3.stats.unitsSpent;
  if (p3.quotaExhausted) {
    console.log(`=== Daily Sync Finished (Quota Reached at P3). Units spent: ${totalUnits} ===`);
    return;
  }

  // Ưu tiên 4: Đào sâu kho phim lịch sử theo từng năm phát hành (Deep Catalog Backfill)
  const cursor = await db.getCrawlCursor();
  let year = cursor.current_year;
  let page = cursor.current_page;
  const minYear = cursor.min_year;
  const currentUtcYear = new Date().getUTCFullYear();

  console.log(`[Priority 4 - Deep Backfill] Resuming from year=${year}, page=${page}...`);
  let maxPagesPerRun = 15;

  while (maxPagesPerRun > 0) {
    maxPagesPerRun -= 1;
    const { movieIds, totalPages } = await fetchTmdbDiscoverByYearPage(config.tmdbToken, year, page);
    const unindexedPageIds = await db.filterUnindexedMovieIds(movieIds);

    console.log(
      `[P4:Backfill] Year ${year} Page ${page}/${totalPages}: ${unindexedPageIds.length} unindexed movies.`,
    );

    const pageOutcome = await processMovieList("P4:Backfill", unindexedPageIds, config, false);
    totalUnits += pageOutcome.stats.unitsSpent;

    if (pageOutcome.quotaExhausted) {
      // Giữ nguyên trang hiện tại để ngày mai quét nốt những phim chưa kịp quét trên trang này
      await db.saveCrawlCursor(year, page, minYear);
      console.log(
        `=== Daily Sync Finished (Quota Reached at P4 year=${year}, page=${page}). Units spent: ${totalUnits} ===`,
      );
      return;
    }

    // Đã quét hết trang hiện tại -> tiến con trỏ sang trang kế tiếp hoặc lùi năm
    if (page < totalPages) {
      page += 1;
    } else {
      year = year > minYear ? year - 1 : currentUtcYear;
      page = 1;
    }
    await db.saveCrawlCursor(year, page, minYear);
  }

  console.log(`=== Daily Sync Completed Cleanly. Total units spent: ${totalUnits} ===`);
}

runDailySync().catch((err) => {
  console.error("Fatal error in daily-sync:", err);
  exitProcess(1);
});