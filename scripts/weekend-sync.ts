import { exitProcess, loadCollectorConfig } from "../supabase/functions/_shared/env.ts";
import { resolveMovieRecapPipeline } from "../supabase/functions/_shared/pipeline.ts";
import { SupabaseAdminClient } from "../supabase/functions/_shared/supabase-admin.ts";
import { fetchTmdbRecent10YearsPage } from "../supabase/functions/_shared/tmdb.ts";

const MIN_VOTE_COUNT = 200;

async function runWeekendSync(): Promise<void> {
  try {
    const dns = await import("node:dns");
    dns.setDefaultResultOrder("ipv4first");
  } catch {
    // Ignore on non-Node runtimes
  }

  const config = loadCollectorConfig();
  const db = new SupabaseAdminClient(config);

  console.log("=== AV-Movie Recap Weekend Sync (Recent 10 Years, vote_count >= 200) Started ===");
  const cursor = await db.getWeekendRecent10yCursor();
  let page = cursor.page;
  let totalUnits = 0;
  let totalProcessed = 0;
  let totalReady = 0;
  let maxPagesPerRun = 25;

  console.log(`[Weekend:10Y] Resuming from page=${page} (vote_count >= ${MIN_VOTE_COUNT})...`);

  while (maxPagesPerRun > 0) {
    maxPagesPerRun -= 1;
    const { movieIds, totalPages } = await fetchTmdbRecent10YearsPage(
      config.tmdbToken,
      page,
      MIN_VOTE_COUNT,
    );
    const unindexedIds = await db.filterUnindexedMovieIds(movieIds);

    console.log(
      `[Weekend:10Y] Page ${page}/${totalPages}: ${unindexedIds.length}/${movieIds.length} unindexed movies.`,
    );

    for (const tmdbId of unindexedIds) {
      try {
        const outcome = await resolveMovieRecapPipeline(tmdbId, "batch", config, { force: false });
        totalUnits += outcome.unitsSpent;

        if (outcome.response.status === "ready") {
          totalProcessed += 1;
          totalReady += 1;
          const viCount = outcome.response.videos.filter((v) => v.language === "vi").length;
          const enCount = outcome.response.videos.filter((v) => v.language === "en").length;
          const providers = outcome.providersUsed.join("+") || "none";
          console.log(
            `[Weekend:10Y:p${page}] ✓ tmdb_id=${tmdbId} -> READY (vi=${viCount}, en=${enCount}, via=${providers}, yt=${outcome.unitsSpent}u)`,
          );
        } else if (!outcome.quotaExhausted) {
          totalProcessed += 1;
          const providers = outcome.providersUsed.join("+") || "none";
          console.log(
            `[Weekend:10Y:p${page}] - tmdb_id=${tmdbId} -> ${outcome.response.status} (via=${providers}, yt=${outcome.unitsSpent}u)`,
          );
        }

        if (outcome.quotaExhausted) {
          await db.saveWeekendRecent10yCursor({ page });
          console.log(
            `=== Weekend Sync Finished (Quota Reached at page=${page}). Processed=${totalProcessed}, Ready=${totalReady}, YouTube units=${totalUnits} ===`,
          );
          return;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[Weekend:10Y:p${page}] ✗ Failed tmdb_id=${tmdbId}: ${msg}`);
      }
    }

    page = page < totalPages ? page + 1 : 1;
    await db.saveWeekendRecent10yCursor({ page });
  }

  console.log(
    `=== Weekend Sync Completed Cleanly. Processed=${totalProcessed}, Ready=${totalReady}, YouTube units=${totalUnits} ===`,
  );
}

runWeekendSync().catch((err) => {
  console.error("Fatal error in weekend-sync:", err);
  exitProcess(1);
});