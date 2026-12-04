import type { PopularTopRatedFeed, TmdbLookupResult, TmdbMovieProfile } from "./types.ts";

const TMDB_BASE_URL = "https://api.themoviedb.org/3";

interface TmdbTranslationItem {
  iso_3166_1?: string;
  iso_639_1?: string;
  data?: {
    title?: string;
    overview?: string;
  };
}

interface TmdbMovieRaw {
  id?: number;
  adult?: boolean;
  title?: string;
  original_title?: string;
  original_language?: string;
  overview?: string;
  release_date?: string;
  status?: string;
  translations?: {
    translations?: TmdbTranslationItem[];
  };
  credits?: {
    cast?: Array<{ name?: string; character?: string; order?: number }>;
    crew?: Array<{ name?: string; job?: string }>;
  };
}

interface TmdbMovieListItem {
  id?: number;
  adult?: boolean;
  release_date?: string;
  vote_count?: number;
}

interface TmdbMovieListResponse {
  page?: number;
  total_pages?: number;
  results?: TmdbMovieListItem[];
}

function buildTmdbRequest(
  pathWithQuery: string,
  tmdbToken: string,
): { url: string; headers: Record<string, string> } {
  const isBearerJwt = tmdbToken.startsWith("eyJ") || tmdbToken.length > 60;
  const headers: Record<string, string> = {
    Accept: "application/json",
  };

  if (isBearerJwt) {
    headers.Authorization = `Bearer ${tmdbToken}`;
    return { url: `${TMDB_BASE_URL}${pathWithQuery}`, headers };
  }

  const separator = pathWithQuery.includes("?") ? "&" : "?";
  return {
    url: `${TMDB_BASE_URL}${pathWithQuery}${separator}api_key=${encodeURIComponent(tmdbToken)}`,
    headers,
  };
}

function todayIsoDateUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function yearsAgoIsoDateUtc(years: number): string {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() - years);
  return d.toISOString().slice(0, 10);
}

export async function fetchTmdbMovieProfile(
  tmdbId: number,
  tmdbToken: string,
): Promise<TmdbLookupResult> {
  const { url, headers } = buildTmdbRequest(
    `/movie/${tmdbId}?language=vi-VN&append_to_response=translations,credits`,
    tmdbToken,
  );

  const response = await fetch(url, { headers });
  if (response.status === 404) {
    return { kind: "not_found" };
  }
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`TMDB movie detail failed (${response.status}): ${body.slice(0, 250)}`);
  }

  const data = (await response.json()) as TmdbMovieRaw;
  if (!data.id || data.adult) {
    return { kind: "not_found" };
  }

  const releaseDate = data.release_date?.trim() ?? "";
  const today = todayIsoDateUtc();
  if (!releaseDate || releaseDate > today) {
    return {
      kind: "unreleased",
      releaseDate: releaseDate || null,
      originalTitle: data.original_title?.trim() || null,
      titleVi: data.title?.trim() || null,
    };
  }

  const releaseYear = Number.parseInt(releaseDate.slice(0, 4), 10);
  if (!Number.isFinite(releaseYear) || releaseYear < 1900) {
    return { kind: "not_found" };
  }

  const translations = data.translations?.translations ?? [];
  const viTrans = translations.find((t) => t.iso_3166_1 === "VN" || t.iso_639_1 === "vi");
  const usTrans =
    translations.find((t) => t.iso_3166_1 === "US" && t.iso_639_1 === "en") ??
    translations.find((t) => t.iso_639_1 === "en");

  const originalTitle = (data.original_title ?? data.title ?? "").trim();
  const originalLanguage = (data.original_language ?? "en").trim();

  const rawViTitle = (viTrans?.data?.title || data.title || "").trim();
  const titleVi = rawViTitle.length > 0 ? rawViTitle : null;

  const rawEnTitle = (
    usTrans?.data?.title ||
    (originalLanguage === "en" ? originalTitle : "")
  ).trim();
  const titleEn = rawEnTitle.length > 0 ? rawEnTitle : null;

  const overviewVi = (viTrans?.data?.overview || data.overview || "").trim();
  const overviewEn = (usTrans?.data?.overview || "").trim();
  let combinedOverview = overviewVi;
  if (overviewEn && overviewVi.length < 80) {
    combinedOverview = overviewVi ? `${overviewVi}\n[EN]: ${overviewEn}` : overviewEn;
  } else if (overviewEn && overviewVi && overviewEn !== overviewVi) {
    combinedOverview = `${overviewVi}\n[EN]: ${overviewEn.slice(0, 500)}`;
  }

  const castList = (data.credits?.cast ?? [])
    .slice(0, 6)
    .map((c) => {
      const actor = c.name?.trim();
      const role = c.character?.trim();
      if (!actor) return "";
      return role ? `${actor} (vai ${role})` : actor;
    })
    .filter(Boolean);

  const director =
    (data.credits?.crew ?? []).find((member) => member.job === "Director")?.name?.trim() ?? null;

  const profile: TmdbMovieProfile = {
    tmdbId: data.id,
    titleVi,
    titleEn,
    originalTitle: originalTitle || titleVi || titleEn || `Movie ${data.id}`,
    originalLanguage,
    releaseDate,
    releaseYear,
    overview: combinedOverview || "Không có mô tả chi tiết trên TMDB.",
    topCast: castList,
    director,
  };

  return { kind: "released", profile };
}

export async function fetchTmdbFeedPage(
  tmdbToken: string,
  feed: PopularTopRatedFeed,
  page: number,
): Promise<{ movieIds: number[]; totalPages: number }> {
  const endpoint = feed === "popular" ? "/movie/popular" : "/movie/top_rated";
  const { url, headers } = buildTmdbRequest(`${endpoint}?language=vi-VN&page=${page}`, tmdbToken);
  const res = await fetch(url, { headers });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`TMDB ${feed} page ${page} failed (${res.status}): ${body.slice(0, 200)}`);
  }

  const today = todayIsoDateUtc();
  const payload = (await res.json()) as TmdbMovieListResponse;
  const movieIds = (payload.results ?? [])
    .filter((m) => m.id && !m.adult && m.release_date && m.release_date <= today)
    .map((m) => m.id as number);

  return {
    movieIds,
    totalPages: Math.min(payload.total_pages ?? 1, 500),
  };
}

export async function fetchTmdbTopSimilarMovieIds(
  tmdbToken: string,
  tmdbId: number,
  limit = 10,
): Promise<number[]> {
  const { url, headers } = buildTmdbRequest(
    `/movie/${tmdbId}/similar?language=vi-VN&page=1`,
    tmdbToken,
  );
  const res = await fetch(url, { headers });
  if (!res.ok) {
    console.warn(`[TMDB] Failed to fetch similar for tmdb_id=${tmdbId} (${res.status})`);
    return [];
  }

  const today = todayIsoDateUtc();
  const payload = (await res.json()) as TmdbMovieListResponse;
  const filtered = (payload.results ?? []).filter(
    (m): m is TmdbMovieListItem & { id: number } =>
      Boolean(m.id) && !m.adult && Boolean(m.release_date) && (m.release_date as string) <= today,
  );

  // Sắp xếp theo vote_count giảm dần và lấy Top N (không đặt ngưỡng vote_count tối thiểu)
  filtered.sort((a, b) => (b.vote_count ?? 0) - (a.vote_count ?? 0));

  const seen = new Set<number>([tmdbId]);
  const topIds: number[] = [];
  for (const item of filtered) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    topIds.push(item.id);
    if (topIds.length >= limit) break;
  }

  return topIds;
}

export async function fetchTmdbRecent10YearsPage(
  tmdbToken: string,
  page: number,
  minVoteCount = 200,
): Promise<{ movieIds: number[]; totalPages: number }> {
  const today = todayIsoDateUtc();
  const tenYearsAgo = yearsAgoIsoDateUtc(10);
  const query =
    `/discover/movie?include_adult=false&include_video=false` +
    `&sort_by=popularity.desc&vote_count.gte=${minVoteCount}` +
    `&primary_release_date.gte=${tenYearsAgo}&primary_release_date.lte=${today}` +
    `&page=${page}`;

  const { url, headers } = buildTmdbRequest(query, tmdbToken);
  const res = await fetch(url, { headers });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`TMDB recent 10y page ${page} failed (${res.status}): ${body.slice(0, 200)}`);
  }

  const payload = (await res.json()) as TmdbMovieListResponse;
  const movieIds = (payload.results ?? [])
    .filter((m) => m.id && !m.adult && m.release_date && m.release_date <= today)
    .map((m) => m.id as number);

  return {
    movieIds,
    totalPages: Math.min(payload.total_pages ?? 1, 500),
  };
}