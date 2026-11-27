import { exitProcess, loadCollectorConfig } from "../supabase/functions/_shared/env.ts";
import { calculateCompositeScore } from "../supabase/functions/_shared/scorer.ts";
import {
  type StoredVideoHealthRow,
  SupabaseAdminClient,
} from "../supabase/functions/_shared/supabase-admin.ts";
import {
  checkYouTubeVideosHealthBatch,
  type VideoHealthStatus,
} from "../supabase/functions/_shared/youtube.ts";

async function runWeeklyHealthcheck(): Promise<void> {
  try {
    const dns = await import("node:dns");
    dns.setDefaultResultOrder("ipv4first");
  } catch {
    // Ignore on non-Node runtimes
  }

  const config = loadCollectorConfig();
  const db = new SupabaseAdminClient(config);

  console.log("=== AV-Movie Recap Weekly Healthcheck Started ===");
  const allRows = await db.getAllRecapVideosForHealthcheck();
  console.log(`Loaded ${allRows.length} stored video records from Supabase.`);

  if (allRows.length === 0) {
    console.log("No videos stored yet. Exiting.");
    return;
  }

  const uniqueVideoIds = Array.from(new Set(allRows.map((r) => r.youtube_video_id)));
  const healthMap = new Map<string, VideoHealthStatus>();
  let checkedVideoIdsCount = 0;

  for (let i = 0; i < uniqueVideoIds.length; i += 50) {
    const batchIds = uniqueVideoIds.slice(i, i + 50);
    const quotaOk = await db.tryConsumeQuota(
      "maintenance",
      1,
      config.maintenanceQuotaLimit,
      config.totalDailyQuotaLimit,
    );

    if (!quotaOk) {
      console.warn("Maintenance quota limit reached. Stopping further YouTube batch checks.");
      break;
    }

    const batchHealth = await checkYouTubeVideosHealthBatch(batchIds, config.youtubeApiKey);
    for (const id of batchIds) {
      const status = batchHealth.get(id) ?? {
        videoId: id,
        isAlivePublic: false,
        isEmbeddable: false,
        viewCount: 0,
        commentCount: 0,
      };
      healthMap.set(id, status);
    }
    checkedVideoIdsCount += batchIds.length;
  }

  console.log(`Checked ${checkedVideoIdsCount}/${uniqueVideoIds.length} unique YouTube videos.`);

  const rowsByMovie = new Map<number, StoredVideoHealthRow[]>();
  for (const row of allRows) {
    if (!healthMap.has(row.youtube_video_id)) continue;
    const group = rowsByMovie.get(row.tmdb_id) ?? [];
    group.push(row);
    rowsByMovie.set(row.tmdb_id, group);
  }

  let deletedVideos = 0;
  let requeuedMovies = 0;

  for (const [tmdbId, movieRows] of rowsByMovie.entries()) {
    const survivors: Array<{
      row: StoredVideoHealthRow;
      health: VideoHealthStatus;
      newScore: number;
    }> = [];
    let hadDeletion = false;

    for (const row of movieRows) {
      const health = healthMap.get(row.youtube_video_id);
      if (!health) continue;

      if (!health.isAlivePublic) {
        await db.deleteVideoRowById(row.id);
        deletedVideos += 1;
        hadDeletion = true;
        console.log(
          `[Healthcheck] Removed dead/private video ${row.youtube_video_id} (tmdb_id=${tmdbId})`,
        );
      } else {
        const newScore = calculateCompositeScore(
          row.match_confidence,
          health.viewCount,
          health.commentCount,
          health.isEmbeddable,
        );
        survivors.push({ row, health, newScore });
      }
    }

    // Sắp xếp theo thứ tự rank cũ tăng dần trước khi gán rank mới 1..N để không bao giờ đụng UNIQUE (tmdb_id, rank)
    survivors.sort((a, b) => a.row.rank - b.row.rank);

    for (let idx = 0; idx < survivors.length; idx++) {
      const item = survivors[idx];
      const nextRank = idx + 1;
      await db.updateVideoRowById(item.row.id, {
        rank: nextRank,
        view_count: item.health.viewCount,
        comment_count: item.health.commentCount,
        is_embeddable: item.health.isEmbeddable,
        final_score: item.newScore,
      });
    }

    if (hadDeletion) {
      await db.updateMovieAfterHealthcheck(tmdbId, survivors.length);
      if (survivors.length === 0) {
        requeuedMovies += 1;
        console.log(
          `[Healthcheck] Movie tmdb_id=${tmdbId} lost all videos -> moved to status='queued' for automatic refill.`,
        );
      }
    }
  }

  console.log(
    `=== Weekly Healthcheck Finished. Deleted videos: ${deletedVideos}, Re-queued movies: ${requeuedMovies} ===`,
  );
}

runWeeklyHealthcheck().catch((err) => {
  console.error("Fatal error in weekly-healthcheck:", err);
  exitProcess(1);
});