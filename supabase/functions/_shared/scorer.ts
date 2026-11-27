import type {
  GeminiCandidateAssessment,
  RankedVideoRecord,
  RecapLanguage,
  YouTubeCandidate,
} from "./types.ts";

const MAX_VIDEOS_PER_MOVIE = 3;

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

export function rankAndSelectTopVideos(
  candidates: YouTubeCandidate[],
  assessments: Map<string, GeminiCandidateAssessment>,
  language: RecapLanguage,
): RankedVideoRecord[] {
  const scored: Array<Omit<RankedVideoRecord, "rank">> = [];

  for (const candidate of candidates) {
    const assessment = assessments.get(candidate.videoId);
    if (!assessment) continue;

    const finalScore = calculateCompositeScore(
      assessment.match_confidence,
      candidate.viewCount,
      candidate.commentCount,
      candidate.isEmbeddable,
    );

    scored.push({
      youtube_video_id: candidate.videoId,
      title: candidate.title,
      channel_title: candidate.channelTitle,
      thumbnail_url: candidate.thumbnailUrl,
      duration_seconds: candidate.durationSeconds,
      language,
      view_count: candidate.viewCount,
      comment_count: candidate.commentCount,
      is_embeddable: candidate.isEmbeddable,
      match_confidence: assessment.match_confidence,
      final_score: finalScore,
      ai_reason: assessment.reason,
      published_at: candidate.publishedAt,
    });
  }

  scored.sort((a, b) => {
    if (b.final_score !== a.final_score) return b.final_score - a.final_score;
    if (b.match_confidence !== a.match_confidence) return b.match_confidence - a.match_confidence;
    return b.view_count - a.view_count;
  });

  return scored.slice(0, MAX_VIDEOS_PER_MOVIE).map((item, idx) => ({
    ...item,
    rank: idx + 1,
  }));
}