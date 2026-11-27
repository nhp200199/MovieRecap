import type { RecapLanguage, TmdbMovieProfile, YouTubeCandidate } from "./types.ts";

const YT_BASE_URL = "https://www.googleapis.com/youtube/v3";

const MIN_DURATION_SECONDS = 360; // 6 phút
const MAX_DURATION_SECONDS = 2400; // 40 phút

const NON_RECAP_TITLE_REGEX =
  /\b(official\s+trailer|teaser\s+trailer|final\s+trailer|ost\b|music\s+video|behind\s+the\s+scenes|making\s+of|hậu\s+trường|nhạc\s+phim|họp\s+báo|press\s+conference|full\s+movie\s+thuyết\s+minh|reaction)\b/i;

const RECAP_OVERRIDE_REGEX = /\b(tóm\s+tắt|recap|story\s+explained|ending\s+explained)\b/i;

interface YouTubeSearchResponse {
  items?: Array<{
    id?: { videoId?: string };
  }>;
}

interface YouTubeVideoItemRaw {
  id?: string;
  snippet?: {
    publishedAt?: string;
    title?: string;
    description?: string;
    channelTitle?: string;
    tags?: string[];
    liveBroadcastContent?: string;
    thumbnails?: {
      maxres?: { url?: string };
      high?: { url?: string };
      medium?: { url?: string };
      default?: { url?: string };
    };
  };
  contentDetails?: {
    duration?: string;
  };
  status?: {
    uploadStatus?: string;
    privacyStatus?: string;
    embeddable?: boolean;
  };
  statistics?: {
    viewCount?: string;
    commentCount?: string;
  };
}

interface YouTubeVideosResponse {
  items?: YouTubeVideoItemRaw[];
}

export function parseIso8601DurationSeconds(isoDuration: string): number {
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i.exec(isoDuration.trim());
  if (!match) return 0;
  const hours = Number.parseInt(match[1] ?? "0", 10);
  const minutes = Number.parseInt(match[2] ?? "0", 10);
  const seconds = Number.parseInt(match[3] ?? "0", 10);
  return hours * 3600 + minutes * 60 + seconds;
}

export function buildYouTubeSearchQuery(profile: TmdbMovieProfile, lang: RecapLanguage): string {
  if (lang === "vi") {
    const primaryTitle = profile.titleVi ?? profile.titleEn ?? profile.originalTitle;
    return `tóm tắt phim ${primaryTitle} ${profile.releaseYear}`;
  }

  const englishTitle = profile.titleEn ?? profile.originalTitle;
  return `${englishTitle} ${profile.releaseYear} movie recap`;
}

export async function searchAndFilterYouTubeCandidates(
  profile: TmdbMovieProfile,
  lang: RecapLanguage,
  youtubeApiKey: string,
): Promise<{ candidates: YouTubeCandidate[]; query: string }> {
  const query = buildYouTubeSearchQuery(profile, lang);
  const searchParams = new URLSearchParams({
    part: "snippet",
    type: "video",
    maxResults: "25",
    q: query,
    relevanceLanguage: lang,
    regionCode: lang === "vi" ? "VN" : "US",
    safeSearch: "none",
    key: youtubeApiKey,
  });

  const searchRes = await fetch(`${YT_BASE_URL}/search?${searchParams.toString()}`);
  if (!searchRes.ok) {
    const errText = await searchRes.text();
    throw new Error(`YouTube search.list failed (${searchRes.status}): ${errText.slice(0, 300)}`);
  }

  const searchData = (await searchRes.json()) as YouTubeSearchResponse;
  const videoIds = Array.from(
    new Set(
      (searchData.items ?? [])
        .map((item) => item.id?.videoId?.trim())
        .filter((id): id is string => Boolean(id)),
    ),
  );

  if (videoIds.length === 0) {
    return { candidates: [], query };
  }

  const detailParams = new URLSearchParams({
    part: "snippet,contentDetails,statistics,status",
    id: videoIds.join(","),
    key: youtubeApiKey,
  });

  const detailRes = await fetch(`${YT_BASE_URL}/videos?${detailParams.toString()}`);
  if (!detailRes.ok) {
    const errText = await detailRes.text();
    throw new Error(`YouTube videos.list failed (${detailRes.status}): ${errText.slice(0, 300)}`);
  }

  const detailData = (await detailRes.json()) as YouTubeVideosResponse;
  const candidates: YouTubeCandidate[] = [];

  for (const item of detailData.items ?? []) {
    const videoId = item.id?.trim();
    const snippet = item.snippet;
    const status = item.status;
    if (!videoId || !snippet || !status) continue;

    if (status.privacyStatus !== "public") continue;
    if (status.uploadStatus && status.uploadStatus !== "processed") continue;
    if (snippet.liveBroadcastContent && snippet.liveBroadcastContent !== "none") continue;

    const durationSeconds = parseIso8601DurationSeconds(item.contentDetails?.duration ?? "");
    if (durationSeconds < MIN_DURATION_SECONDS || durationSeconds > MAX_DURATION_SECONDS) {
      continue;
    }

    const title = (snippet.title ?? "").trim();
    if (!title) continue;
    if (NON_RECAP_TITLE_REGEX.test(title) && !RECAP_OVERRIDE_REGEX.test(title)) {
      continue;
    }

    const thumbnailUrl =
      snippet.thumbnails?.high?.url ||
      snippet.thumbnails?.medium?.url ||
      snippet.thumbnails?.maxres?.url ||
      `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

    const viewCount = Number.parseInt(item.statistics?.viewCount ?? "0", 10) || 0;
    const commentCount = Number.parseInt(item.statistics?.commentCount ?? "0", 10) || 0;

    candidates.push({
      videoId,
      title,
      channelTitle: (snippet.channelTitle ?? "YouTube").trim(),
      description: snippet.description ?? "",
      tags: (snippet.tags ?? []).slice(0, 15),
      thumbnailUrl,
      durationSeconds,
      viewCount,
      commentCount,
      isEmbeddable: status.embeddable !== false,
      publishedAt: snippet.publishedAt ?? new Date().toISOString(),
    });
  }

  return {
    candidates: candidates.slice(0, 12),
    query,
  };
}

export interface VideoHealthStatus {
  videoId: string;
  isAlivePublic: boolean;
  isEmbeddable: boolean;
  viewCount: number;
  commentCount: number;
}

export async function checkYouTubeVideosHealthBatch(
  videoIds: string[],
  youtubeApiKey: string,
): Promise<Map<string, VideoHealthStatus>> {
  const result = new Map<string, VideoHealthStatus>();
  if (videoIds.length === 0) return result;

  const params = new URLSearchParams({
    part: "status,statistics",
    id: videoIds.slice(0, 50).join(","),
    key: youtubeApiKey,
  });

  const res = await fetch(`${YT_BASE_URL}/videos?${params.toString()}`);
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`YouTube healthcheck videos.list failed (${res.status}): ${errText.slice(0, 250)}`);
  }

  const payload = (await res.json()) as YouTubeVideosResponse;
  for (const item of payload.items ?? []) {
    const id = item.id?.trim();
    if (!id) continue;
    const isAlivePublic =
      item.status?.privacyStatus === "public" &&
      (!item.status?.uploadStatus || item.status.uploadStatus === "processed");

    result.set(id, {
      videoId: id,
      isAlivePublic,
      isEmbeddable: item.status?.embeddable !== false,
      viewCount: Number.parseInt(item.statistics?.viewCount ?? "0", 10) || 0,
      commentCount: Number.parseInt(item.statistics?.commentCount ?? "0", 10) || 0,
    });
  }

  return result;
}