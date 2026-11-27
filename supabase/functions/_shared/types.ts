export type RecapLanguage = "vi" | "en";

export type MovieRecapStatusType =
  | "ready"
  | "unindexed"
  | "not_found"
  | "queued"
  | "searching";

export type QuotaBucket = "ondemand" | "batch" | "maintenance";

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
}

export interface GeminiCandidateAssessment {
  video_id: string;
  is_exact_movie_match: boolean;
  is_full_plot_recap: boolean;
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

export interface CrawlCursor {
  cursor_key: string;
  current_year: number;
  current_page: number;
  min_year: number;
}