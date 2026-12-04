import type { RecapLanguage, TmdbMovieProfile, YouTubeCandidate } from "./types.ts";

const YT_BASE_URL = "https://www.googleapis.com/youtube/v3";

const MIN_DURATION_SECONDS = 180; // 3 phút
const MAX_DURATION_SECONDS = 3600; // 60 phút

// Chặn tuyệt đối các bản phim lậu full (không override)
const FULL_MOVIE_BLOCK_REGEX =
  /\b(full\s+movie|phim\s+full|trọn\s+bộ|thuyết\s+minh\s+full|vietsub\s+full|lồng\s+tiếng\s+full|phim\s+lẻ\s+full)\b/i;

// Chặn trailer, nhạc phim, hậu trường, reaction... (trừ khi tiêu đề có dấu hiệu recap/review rõ ràng)
const NON_CONTENT_TITLE_REGEX =
  /\b(official\s+trailer|teaser\s+trailer|final\s+trailer|ost\b|music\s+video|soundtrack|behind\s+the\s+scenes|making\s+of|hậu\s+trường|nhạc\s+phim|họp\s+báo|press\s+conference|reaction)\b/i;

const CONTENT_OVERRIDE_REGEX =
  /\b(tóm\s+tắt|review|recap|story\s+explained|ending\s+explained|phân\s+tích|đánh\s+giá)\b/i;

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
    const primaryTitle = (profile.titleVi ?? profile.titleEn ?? profile.originalTitle).trim();
    const wordCount = primaryTitle.split(/\s+/).filter(Boolean).length;
    const isShortOrAmbiguous = wordCount <= 1 || primaryTitle.length <= 5;

    if (isShortOrAmbiguous) {
      const altTitle =
        profile.titleEn && profile.titleEn.toLowerCase() !== primaryTitle.toLowerCase()
          ? profile.titleEn
          : profile.originalTitle.toLowerCase() !== primaryTitle.toLowerCase()
            ? profile.originalTitle
            : null;
      return altTitle
        ? `review tóm tắt phim ${primaryTitle} ${altTitle}`
        : `review tóm tắt phim ${primaryTitle} ${profile.releaseYear}`;
    }

    // Không ép năm phát hành vào query Tiếng Việt để không bỏ sót các kênh VN đặt tít không ghi năm
    return `review tóm tắt phim ${primaryTitle}`;
  }

  const englishTitle = (profile.titleEn ?? profile.originalTitle).trim();
  return `${englishTitle} ${profile.releaseYear} movie recap review`;
}

export async function searchYouTubeVideoIdsViaApi(
  query: string,
  lang: RecapLanguage,
  youtubeApiKey: string,
): Promise<{ videoIds: string[]; quotaExceeded: boolean }> {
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
    if (searchRes.status === 403 && /quotaExceeded/i.test(errText)) {
      return { videoIds: [], quotaExceeded: true };
    }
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

  return { videoIds, quotaExceeded: false };
}

export async function fetchAndFilterYouTubeVideoDetails(
  videoIds: string[],
  searchLang: RecapLanguage,
  youtubeApiKey: string,
  maxCandidates = 14,
): Promise<YouTubeCandidate[]> {
  const uniqueIds = Array.from(new Set(videoIds.map((id) => id.trim()).filter(Boolean))).slice(0, 50);
  if (uniqueIds.length === 0) return [];

  const detailParams = new URLSearchParams({
    part: "snippet,contentDetails,statistics,status",
    id: uniqueIds.join(","),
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
    if (FULL_MOVIE_BLOCK_REGEX.test(title)) {
      continue;
    }
    if (NON_CONTENT_TITLE_REGEX.test(title) && !CONTENT_OVERRIDE_REGEX.test(title)) {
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
      searchLang,
    });
  }

  return candidates.slice(0, maxCandidates);
}