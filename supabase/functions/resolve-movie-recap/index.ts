import { getOptionalEnv, loadCollectorConfig } from "../_shared/env.ts";
import { resolveMovieRecapPipeline } from "../_shared/pipeline.ts";

declare const Deno: {
  serve: (handler: (req: Request) => Response | Promise<Response>) => void;
};

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 12;
const ipHits = new Map<string, number[]>();

function isRateLimited(ip: string): boolean {
  const now = Date.now();
  const timestamps = (ipHits.get(ip) ?? []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (timestamps.length >= RATE_LIMIT_MAX_REQUESTS) {
    ipHits.set(ip, timestamps);
    return true;
  }
  timestamps.push(now);
  ipHits.set(ip, timestamps);
  return false;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
    },
  });
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: CORS_HEADERS });
  }

  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed. Use POST." }, 405);
  }

  const expectedAnonKey = getOptionalEnv("SUPABASE_ANON_KEY");
  if (expectedAnonKey) {
    const authHeader = req.headers.get("authorization") ?? "";
    const apiKeyHeader = req.headers.get("apikey") ?? "";
    const bearerToken = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (bearerToken !== expectedAnonKey && apiKeyHeader !== expectedAnonKey) {
      // Supabase Edge runtime injects its own SUPABASE_ANON_KEY; only reject if caller sent neither apikey nor Bearer header
      if (!bearerToken && !apiKeyHeader) {
        return jsonResponse({ error: "Missing authorization or apikey header." }, 401);
      }
    }
  }

  const clientIp =
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    req.headers.get("cf-connecting-ip") ??
    "unknown";

  if (isRateLimited(clientIp)) {
    return jsonResponse({ error: "Too many on-demand requests. Please wait a moment." }, 429);
  }

  let tmdbId = 0;
  try {
    const payload = (await req.json()) as { tmdb_id?: unknown };
    const parsed =
      typeof payload.tmdb_id === "number"
        ? payload.tmdb_id
        : Number.parseInt(String(payload.tmdb_id ?? ""), 10);
    if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 10_000_000) {
      return jsonResponse({ error: "Invalid tmdb_id. Must be a positive integer." }, 400);
    }
    tmdbId = parsed;
  } catch {
    return jsonResponse({ error: "Invalid JSON body." }, 400);
  }

  try {
    const config = loadCollectorConfig();
    const outcome = await resolveMovieRecapPipeline(tmdbId, "ondemand", config);
    return jsonResponse(outcome.response, 200);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[resolve-movie-recap] Error for tmdb_id=${tmdbId}:`, message);
    return jsonResponse({ error: "Internal collector error." }, 500);
  }
});