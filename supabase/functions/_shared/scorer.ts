import type {
  GeminiCandidateAssessment,
  RankedVideoRecord,
  RecapLanguage,
  VideoContentType,
  YouTubeCandidate,
} from "./types.ts";

const MAX_RECAPS_PER_LANGUAGE = 2;
const MAX_REVIEWS_PER_LANGUAGE = 1;

export function calculateCompositeScore(
  matchConfidence: number,
  viewCount: number,
  commentCount: number,
  isEmbeddable: boolean,
): number {
  const clampedMatch = Math.max(0, Math.min(100, matchConfidence));
  const viewScore = Math.min(100, (Math.log10(Math.max(0, viewCount) + 1) / 6.5) * 100);
  const commentScore = Math.min(100, (Math.log10(Math.max(0, commentCount) + 1) / 3.5) * 100);
  const embedScore = isEmbeddable ? 100 : 0;

  const rawScore =
    0.55 * clampedMatch +
    0.25 * viewScore +
    0.12 * commentScore +
    0.08 * embedScore;

  return Math.round(rawScore * 100) / 100;
}

type UnrankedVideo = Omit<RankedVideoRecord, "rank">;

function sortByScoreDesc(items: UnrankedVideo[]): UnrankedVideo[] {
  return [...items].sort((a, b) => {
    if (b.final_score !== a.final_score) return b.final_score - a.final_score;
    if (b.match_confidence !== a.match_confidence) return b.match_confidence - a.match_confidence;
    return b.view_count - a.view_count;
  });
}

export function rankAndSelectBilingualVideos(
  candidates: YouTubeCandidate[],
  assessments: Map<string, GeminiCandidateAssessment>,
): RankedVideoRecord[] {
  const buckets: Record<RecapLanguage, Record<VideoContentType, UnrankedVideo[]>> = {
    vi: { recap: [], review: [] },
    en: { recap: [], review: [] },
  };

  for (const candidate of candidates) {
    const assessment = assessments.get(candidate.videoId);
    if (!assessment) continue;
    if (assessment.detected_language !== "vi" && assessment.detected_language !== "en") continue;
    if (assessment.content_type !== "recap" && assessment.content_type !== "review") continue;

    const finalScore = calculateCompositeScore(
      assessment.match_confidence,
      candidate.viewCount,
      candidate.commentCount,
      candidate.isEmbeddable,
    );

    buckets[assessment.detected_language][assessment.content_type].push({
      youtube_video_id: candidate.videoId,
      title: candidate.title,
      channel_title: candidate.channelTitle,
      thumbnail_url: candidate.thumbnailUrl,
      duration_seconds: candidate.durationSeconds,
      language: assessment.detected_language,
      content_type: assessment.content_type,
      view_count: candidate.viewCount,
      comment_count: candidate.commentCount,
      is_embeddable: candidate.isEmbeddable,
      match_confidence: assessment.match_confidence,
      final_score: finalScore,
      ai_reason: assessment.reason,
      published_at: candidate.publishedAt,
    });
  }

  // Thứ tự hiển thị chuẩn: VI (2 recap -> 1 review) -> EN (2 recap -> 1 review)
  const selected: UnrankedVideo[] = [
    ...sortByScoreDesc(buckets.vi.recap).slice(0, MAX_RECAPS_PER_LANGUAGE),
    ...sortByScoreDesc(buckets.vi.review).slice(0, MAX_REVIEWS_PER_LANGUAGE),
    ...sortByScoreDesc(buckets.en.recap).slice(0, MAX_RECAPS_PER_LANGUAGE),
    ...sortByScoreDesc(buckets.en.review).slice(0, MAX_REVIEWS_PER_LANGUAGE),
  ];

  return selected.map((item, idx) => ({
    ...item,
    rank: idx + 1,
  }));
}