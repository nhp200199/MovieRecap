export type RecapLanguage = "vi" | "en";

export type VideoContentType = "recap" | "review";

export type SearchProviderName =
  | "youtube"
  | "serpapi"
  | "exa"
  | "tavily"
  | "brave"
  | "serper";

export type MovieRecapStatusType =
  | "ready"
  | "unindexed"
  | "not_found"
  | "queued"
  | "searching";

export type QuotaBucket = "ondemand" | "batch" | "maintenance";

export interface ExternalProviderConfig {
  apiKey?: string;
  dailyLimit: number;
  monthlyLimit: number;
  lifetimeLimit: number;
}

export interface CollectorConfig {
  supabaseUrl: string;
  supabaseServiceRoleKey: string;
  tmdbToken: string;
  youtubeApiKey: string;
  geminiApiKey: string;
  geminiModel: string;
  ondemandQuotaLimit: number;
  batchQuotaLimit: number;
  maintenanceQuotaLimit: number;
  totalDailyQuotaLimit: number;
  youtubeDetailsReserveUnits: number;
  searchProviders: {
    serpapi: ExternalProviderConfig;
    exa: ExternalProviderConfig;
    tavily: ExternalProviderConfig;
    brave: ExternalProviderConfig;
    serper: ExternalProviderConfig;
  };
}

export interface TmdbMovieProfile {
  tmdbId: number;
  titleVi: string | null;
  titleEn: string | null;
  originalTitle: string;
  originalLanguage: string;
  releaseDate: string;
  releaseYear: number;
  overview: string;
  topCast: string[];
  director: string | null;
}

export type TmdbLookupResult =
  | { kind: "not_found" }
  | { kind: "unreleased"; releaseDate: string | null; originalTitle: string | null; titleVi: string | null }
  | { kind: "released"; profile: TmdbMovieProfile };

export interface YouTubeCandidate {
  videoId: string;
  title: string;
  channelTitle: string;
  description: string;
  tags: string[];
  thumbnailUrl: string;
  durationSeconds: number;
  viewCount: number;
  commentCount: number;
  isEmbeddable: boolean;
  publishedAt: string;
  searchLang: RecapLanguage;
}

export interface GeminiCandidateAssessment {
  video_id: string;
  is_exact_movie_match: boolean;
  content_type: "recap" | "review" | "other";
  detected_language: "vi" | "en" | "other";
  match_confidence: number;
  reason: string;
}

export interface RankedVideoRecord {
  rank: number;
  youtube_video_id: string;
  title: string;
  channel_title: string;
  thumbnail_url: string;
  duration_seconds: number;
  language: RecapLanguage;
  content_type: VideoContentType;
  view_count: number;
  comment_count: number;
  is_embeddable: boolean;
  match_confidence: number;
  final_score: number;
  ai_reason: string;
  published_at: string;
}

export interface PublicRecapVideo {
  rank: number;
  youtube_video_id: string;
  youtube_url: string;
  title: string;
  channel_title: string;
  thumbnail_url: string;
  duration_seconds: number;
  language: RecapLanguage;
  content_type: VideoContentType;
  view_count: number;
  comment_count: number;
  is_embeddable: boolean;
}

export interface MovieRecapResponse {
  tmdb_id: number;
  status: MovieRecapStatusType;
  resolved_language: RecapLanguage | null;
  next_retry_at: string | null;
  videos: PublicRecapVideo[];
}

export type PopularTopRatedFeed = "popular" | "top_rated";

export interface PopularTopRatedCursorState {
  active_feed: PopularTopRatedFeed;
  popular_page: number;
  top_rated_page: number;
}

export interface WeekendRecent10yCursorState {
  page: number;
}