import {
  exitProcess,
  getCliArgs,
  loadCollectorConfig,
} from "../supabase/functions/_shared/env.ts";
import { resolveMovieRecapPipeline } from "../supabase/functions/_shared/pipeline.ts";

async function main(): Promise<void> {
  // Ưu tiên IPv4 trên macOS/Node để tránh nghẽn kết nối IPv6 tới TMDB/Google
  try {
    const dns = await import("node:dns");
    dns.setDefaultResultOrder("ipv4first");
  } catch {
    // Ignore on non-Node runtimes
  }

  const args = getCliArgs();
  const force = args.includes("--force");
  const rawId = args.find((a) => !a.startsWith("--")) ?? "558449"; // Mặc định: Gladiator II (558449)
  const tmdbId = Number.parseInt(rawId, 10);

  if (!Number.isInteger(tmdbId) || tmdbId <= 0) {
    console.error("Usage: npm run test:movie -- <tmdb_id> [--force]");
    exitProcess(1);
  }

  const config = loadCollectorConfig();
  console.log(`Testing bilingual recap/review collector for tmdb_id=${tmdbId} (force=${force})...`);

  const startedAt = Date.now();
  const outcome = await resolveMovieRecapPipeline(tmdbId, "ondemand", config, { force });
  const elapsedMs = Date.now() - startedAt;

  console.log(
    `\nCompleted in ${elapsedMs}ms | Providers: ${outcome.providersUsed.join(", ") || "none"} | YouTube units spent: ${outcome.unitsSpent}`,
  );
  console.log("Unified JSON Response (identical for Step 1 & Step 2):");
  console.log(JSON.stringify(outcome.response, null, 2));
}

main().catch((err) => {
  console.error("Test failed:", err);
  exitProcess(1);
});