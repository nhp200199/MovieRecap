import type { TmdbLookupResult, TmdbMovieProfile } from "./types.ts";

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

interface TmdbMovieListResponse {
  page?: number;
  total_pages?: number;
  results?: Array<{
    id?: number;
    adult?: boolean;
    release_date?: string;
  }>;
}

function buildTmdbRequest(pathWithQuery: string, tmdbToken: string): { url: string; headers: Record<string, string> } {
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

export async function fetchTmdbMovieProfile(tmdbId: number, tmdbToken: string): Promise<TmdbLookupResult> {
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

export async function fetchTmdbHotMovieIds(tmdbToken: string, pagesPerFeed = 3): Promise<number[]> {
  const feeds = [
    "/trending/movie/day?language=vi-VN",
    "/movie/now_playing?language=vi-VN&region=VN",
    "/movie/popular?language=vi-VN",
    "/movie/top_rated?language=vi-VN",
  ];

  const today = todayIsoDateUtc();
  const seen = new Set<number>();
  const orderedIds: number[] = [];

  for (const feed of feeds) {
    for (let page = 1; page <= pagesPerFeed; page++) {
      const { url, headers } = buildTmdbRequest(`${feed}&page=${page}`, tmdbToken);
      const res = await fetch(url, { headers });
      if (!res.ok) continue;

      const payload = (await res.json()) as TmdbMovieListResponse;
      for (const item of payload.results ?? []) {
        if (!item.id || item.adult) continue;
        if (!item.release_date || item.release_date > today) continue;
        if (!seen.has(item.id)) {
          seen.add(item.id);
          orderedIds.push(item.id);
        }
      }
    }
  }

  return orderedIds;
}

export async function fetchTmdbDiscoverByYearPage(
  tmdbToken: string,
  year: number,
  page: number,
): Promise<{ movieIds: number[]; totalPages: number }> {
  const today = todayIsoDateUtc();
  const query =
    `/discover/movie?include_adult=false&include_video=false` +
    `&sort_by=vote_count.desc&vote_count.gte=30` +
    `&primary_release_year=${year}&primary_release_date.lte=${today}` +
    `&page=${page}`;

  const { url, headers } = buildTmdbRequest(query, tmdbToken);
  const res = await fetch(url, { headers });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`TMDB discover failed (${res.status}): ${body.slice(0, 200)}`);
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