import { hasExternalSearchProviders } from "./env.ts";
import type { SupabaseAdminClient } from "./supabase-admin.ts";
import type {
  CollectorConfig,
  ExternalProviderConfig,
  RecapLanguage,
  SearchProviderName,
  TmdbMovieProfile,
  YouTubeCandidate,
} from "./types.ts";
import {
  buildYouTubeSearchQuery,
  fetchAndFilterYouTubeVideoDetails,
  searchYouTubeVideoIdsViaApi,
} from "./youtube.ts";

const YOUTUBE_SEARCH_UNITS = 100;
const YOUTUBE_DETAILS_UNITS = 1;
const YOUTUBE_VIDEO_ID_REGEX = /^[a-zA-Z0-9_-]{11}$/;

// Đánh dấu các provider đã hết quota trong phiên chạy hiện tại để không gọi lặp lại vô ích
const exhaustedInRun = new Set<SearchProviderName>();

export interface WaterfallSearchResult {
  candidates: YouTubeCandidate[];
  providerUsed: SearchProviderName | null;
  query: string;
  quotaExhausted: boolean;
  youtubeUnitsSpent: number;
}

export function extractYouTubeVideoIdFromUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();

    if (parsed.pathname.toLowerCase().startsWith("/shorts/")) {
      return null;
    }

    if (host === "youtu.be") {
      const id = parsed.pathname.replace(/^\/+/, "").split("/")[0] ?? "";
      return YOUTUBE_VIDEO_ID_REGEX.test(id) ? id : null;
    }

    if (host.endsWith("youtube.com")) {
      const v = parsed.searchParams.get("v")?.trim() ?? "";
      if (YOUTUBE_VIDEO_ID_REGEX.test(v)) return v;

      const embedMatch = /^\/(?:embed|v)\/([a-zA-Z0-9_-]{11})/.exec(parsed.pathname);
      if (embedMatch) return embedMatch[1];
    }
  } catch {
    return null;
  }

  return null;
}

function extractVideoIdsFromUrls(urls: string[]): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const url of urls) {
    const id = extractYouTubeVideoIdFromUrl(url);
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

async function searchViaSerpApi(
  query: string,
  lang: RecapLanguage,
  apiKey: string,
): Promise<{ videoIds: string[]; rateLimited: boolean }> {
  const params = new URLSearchParams({
    engine: "youtube",
    search_query: query,
    hl: lang,
    gl: lang === "vi" ? "vn" : "us",
    api_key: apiKey,
  });
  const res = await fetch(`https://serpapi.com/search.json?${params.toString()}`, {
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 429 || res.status === 402) {
    return { videoIds: [], rateLimited: true };
  }
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`SerpApi failed (${res.status}): ${txt.slice(0, 200)}`);
  }

  const data = (await res.json()) as {
    video_results?: Array<{ link?: string }>;
  };
  const urls = (data.video_results ?? []).map((r) => r.link ?? "").filter(Boolean);
  return { videoIds: extractVideoIdsFromUrls(urls), rateLimited: false };
}

async function searchViaExa(
  query: string,
  apiKey: string,
): Promise<{ videoIds: string[]; rateLimited: boolean }> {
  const res = await fetch("https://api.exa.ai/search", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
    },
    signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({
      query,
      type: "auto",
      numResults: 20,
      includeDomains: ["youtube.com", "youtu.be"],
    }),
  });
  if (res.status === 429 || res.status === 402) {
    return { videoIds: [], rateLimited: true };
  }
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Exa failed (${res.status}): ${txt.slice(0, 200)}`);
  }

  const data = (await res.json()) as { results?: Array<{ url?: string }> };
  const urls = (data.results ?? []).map((r) => r.url ?? "").filter(Boolean);
  return { videoIds: extractVideoIdsFromUrls(urls), rateLimited: false };
}

async function searchViaTavily(
  query: string,
  apiKey: string,
): Promise<{ videoIds: string[]; rateLimited: boolean }> {
  const res = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({
      query,
      search_depth: "basic",
      max_results: 20,
      include_domains: ["youtube.com"],
    }),
  });
  if (res.status === 429 || res.status === 402) {
    return { videoIds: [], rateLimited: true };
  }
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Tavily failed (${res.status}): ${txt.slice(0, 200)}`);
  }

  const data = (await res.json()) as { results?: Array<{ url?: string }> };
  const urls = (data.results ?? []).map((r) => r.url ?? "").filter(Boolean);
  return { videoIds: extractVideoIdsFromUrls(urls), rateLimited: false };
}

async function searchViaBrave(
  query: string,
  lang: RecapLanguage,
  apiKey: string,
): Promise<{ videoIds: string[]; rateLimited: boolean }> {
  const params = new URLSearchParams({
    q: `site:youtube.com/watch ${query}`,
    count: "20",
    search_lang: lang,
    country: lang === "vi" ? "VN" : "US",
  });
  const res = await fetch(`https://api.search.brave.com/res/v1/web/search?${params.toString()}`, {
    headers: {
      Accept: "application/json",
      "X-Subscription-Token": apiKey,
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 429 || res.status === 402) {
    return { videoIds: [], rateLimited: true };
  }
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Brave Search failed (${res.status}): ${txt.slice(0, 200)}`);
  }

  const data = (await res.json()) as {
    web?: { results?: Array<{ url?: string }> };
    videos?: { results?: Array<{ url?: string }> };
  };
  const urls = [
    ...(data.videos?.results ?? []).map((r) => r.url ?? ""),
    ...(data.web?.results ?? []).map((r) => r.url ?? ""),
  ].filter(Boolean);
  return { videoIds: extractVideoIdsFromUrls(urls), rateLimited: false };
}

async function searchViaSerper(
  query: string,
  lang: RecapLanguage,
  apiKey: string,
): Promise<{ videoIds: string[]; rateLimited: boolean }> {
  const res = await fetch("https://google.serper.dev/search", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-API-KEY": apiKey,
    },
    signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({
      q: `site:youtube.com/watch ${query}`,
      num: 20,
      gl: lang === "vi" ? "vn" : "us",
      hl: lang,
    }),
  });
  if (res.status === 429 || res.status === 402 || res.status === 403) {
    return { videoIds: [], rateLimited: true };
  }
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Serper failed (${res.status}): ${txt.slice(0, 200)}`);
  }

  const data = (await res.json()) as {
    organic?: Array<{ link?: string }>;
    videos?: Array<{ link?: string }>;
  };
  const urls = [
    ...(data.videos ?? []).map((r) => r.link ?? ""),
    ...(data.organic ?? []).map((r) => r.link ?? ""),
  ].filter(Boolean);
  return { videoIds: extractVideoIdsFromUrls(urls), rateLimited: false };
}

async function runExternalProvider(
  provider: Exclude<SearchProviderName, "youtube">,
  query: string,
  lang: RecapLanguage,
  apiKey: string,
): Promise<{ videoIds: string[]; rateLimited: boolean }> {
  switch (provider) {
    case "serpapi":
      return await searchViaSerpApi(query, lang, apiKey);
    case "exa":
      return await searchViaExa(query, apiKey);
    case "tavily":
      return await searchViaTavily(query, apiKey);
    case "brave":
      return await searchViaBrave(query, lang, apiKey);
    case "serper":
      return await searchViaSerper(query, lang, apiKey);
  }
}

export async function searchCandidatesWithWaterfall(
  db: SupabaseAdminClient,
  profile: TmdbMovieProfile,
  lang: RecapLanguage,
  mode: "ondemand" | "batch",
  config: CollectorConfig,
  maxCandidates = 14,
): Promise<WaterfallSearchResult> {
  const query = buildYouTubeSearchQuery(profile, lang);
  const bucketLimit =
    mode === "ondemand" ? config.ondemandQuotaLimit : config.batchQuotaLimit;

  // Khi có provider ngoài, chừa lại youtubeDetailsReserveUnits trong bucket batch cho videos.list (1u/lần)
  const youtubeSearchBucketLimit =
    mode === "batch" && hasExternalSearchProviders(config)
      ? Math.max(0, bucketLimit - config.youtubeDetailsReserveUnits)
      : bucketLimit;

  // 1. Thử YouTube search.list trước (kết quả sát YouTube nhất)
  if (!exhaustedInRun.has("youtube") && youtubeSearchBucketLimit >= YOUTUBE_SEARCH_UNITS + YOUTUBE_DETAILS_UNITS) {
    const ytQuotaOk = await db.tryConsumeQuota(
      mode,
      YOUTUBE_SEARCH_UNITS + YOUTUBE_DETAILS_UNITS,
      youtubeSearchBucketLimit,
      config.totalDailyQuotaLimit,
    );

    if (ytQuotaOk) {
      try {
        const ytSearch = await searchYouTubeVideoIdsViaApi(query, lang, config.youtubeApiKey);
        if (ytSearch.quotaExceeded) {
          console.warn("[Waterfall] YouTube API returned quotaExceeded; falling back to external providers.");
          exhaustedInRun.add("youtube");
        } else {
          const candidates = await fetchAndFilterYouTubeVideoDetails(
            ytSearch.videoIds,
            lang,
            config.youtubeApiKey,
            maxCandidates,
          );
          return {
            candidates,
            providerUsed: "youtube",
            query,
            quotaExhausted: false,
            youtubeUnitsSpent: YOUTUBE_SEARCH_UNITS + YOUTUBE_DETAILS_UNITS,
          };
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[Waterfall] YouTube search error (${msg}); falling back to next provider...`);
      }
    } else {
      exhaustedInRun.add("youtube");
    }
  }

  // 2. Thác đổ qua các Search Provider bên thứ 3 (chỉ chạy những nguồn đã cấu hình API key)
  const externalOrder: Array<{
    name: Exclude<SearchProviderName, "youtube">;
    cfg: ExternalProviderConfig;
  }> = [
    { name: "serpapi", cfg: config.searchProviders.serpapi },
    { name: "exa", cfg: config.searchProviders.exa },
    { name: "tavily", cfg: config.searchProviders.tavily },
    { name: "brave", cfg: config.searchProviders.brave },
    { name: "serper", cfg: config.searchProviders.serper },
  ];

  for (const { name, cfg } of externalOrder) {
    if (!cfg.apiKey || exhaustedInRun.has(name)) continue;

    const providerQuotaOk = await db.tryConsumeSearchProviderQuota(
      name,
      cfg.dailyLimit,
      cfg.monthlyLimit,
      cfg.lifetimeLimit,
    );
    if (!providerQuotaOk) {
      exhaustedInRun.add(name);
      continue;
    }

    try {
      const extResult = await runExternalProvider(name, query, lang, cfg.apiKey);
      if (extResult.rateLimited) {
        console.warn(`[Waterfall] Provider ${name} rate-limited/exhausted; switching to next...`);
        exhaustedInRun.add(name);
        continue;
      }

      if (extResult.videoIds.length === 0) {
        return {
          candidates: [],
          providerUsed: name,
          query,
          quotaExhausted: false,
          youtubeUnitsSpent: 0,
        };
      }

      const hasDetailsUnit = await db.tryConsumeQuota(
        mode,
        YOUTUBE_DETAILS_UNITS,
        bucketLimit,
        config.totalDailyQuotaLimit,
      );
      if (!hasDetailsUnit) {
        return {
          candidates: [],
          providerUsed: null,
          query,
          quotaExhausted: true,
          youtubeUnitsSpent: 0,
        };
      }

      const candidates = await fetchAndFilterYouTubeVideoDetails(
        extResult.videoIds,
        lang,
        config.youtubeApiKey,
        maxCandidates,
      );
      return {
        candidates,
        providerUsed: name,
        query,
        quotaExhausted: false,
        youtubeUnitsSpent: YOUTUBE_DETAILS_UNITS,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[Waterfall] Provider ${name} failed (${msg}); trying next provider...`);
    }
  }

  return {
    candidates: [],
    providerUsed: null,
    query,
    quotaExhausted: true,
    youtubeUnitsSpent: 0,
  };
}