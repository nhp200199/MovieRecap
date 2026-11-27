import type {
  GeminiCandidateAssessment,
  RecapLanguage,
  TmdbMovieProfile,
  YouTubeCandidate,
} from "./types.ts";

const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/models";
const MIN_CONFIDENCE_SCORE = 75;

function buildDescriptionExcerpt(description: string): string {
  const clean = description.replace(/\s+/g, " ").trim();
  if (clean.length <= 1000) return clean;
  return `${clean.slice(0, 700)} ... ${clean.slice(-300)}`;
}

function buildVerificationPrompt(
  profile: TmdbMovieProfile,
  candidates: YouTubeCandidate[],
  targetLang: RecapLanguage,
): string {
  const castLine =
    profile.topCast.length > 0
      ? profile.topCast.join(", ")
      : "Không có dữ liệu diễn viên";
  const directorLine = profile.director ? `Đạo diễn: ${profile.director} | ` : "";

  const candidatesPayload = candidates.map((c) => ({
    video_id: c.videoId,
    title: c.title,
    channel_title: c.channelTitle,
    duration_minutes: Math.round((c.durationSeconds / 60) * 10) / 10,
    tags: c.tags,
    description_excerpt: buildDescriptionExcerpt(c.description),
  }));

  return `Bạn là bộ kiểm định dữ liệu điện ảnh chính xác cao. Nhiệm vụ của bạn là đối chiếu danh sách video YouTube ứng viên với Hồ sơ phim chuẩn từ TMDB để xác định video nào thực sự là VIDEO KỂ LẠI / TÓM TẮT CỐT TRUYỆN (Movie Recap / Plot Summary) bằng ngôn ngữ "${targetLang}" của ĐÚNG bộ phim này.

[HỒ SƠ PHIM CHUẨN TMDB]
- Tên Tiếng Việt: ${profile.titleVi ?? "(Chưa có)"}
- Tên Tiếng Anh: ${profile.titleEn ?? "(Chưa có)"}
- Tên gốc: ${profile.originalTitle} (${profile.originalLanguage})
- Năm phát hành: ${profile.releaseYear} (${profile.releaseDate})
- ${directorLine}Diễn viên/Nhân vật chính: ${castLine}
- Tóm tắt nội dung gốc (Overview): ${profile.overview}

[QUY TẮC KIỂM ĐỊNH NGHIÊM NGẶT]
1. ĐÚNG PHIM & ĐÚNG PHẦN: Video phải kể về đúng bộ phim phát hành năm ${profile.releaseYear} ở trên. Loại bỏ tuyệt đối nếu video nói về phần khác (VD: Phần 1 thay vì Phần 2), bản sản xuất năm khác, phim dài tập trùng tên, hoặc video tổng hợp "Top 5/Top 10 phim". Lưu ý: Các kênh tóm tắt phim thường đặt tiêu đề giật tít câu view (không ghi tên phim trên tiêu đề) nhưng có mô tả tình tiết nhân vật hoặc ghi tên phim trong mô tả/tags — hãy đối chiếu kỹ tình tiết và tên nhân vật với Overview của TMDB.
2. ĐÚNG ĐỊNH DẠNG RECAP (KỂ TRỌN CỐT TRUYỆN): Chỉ chấp nhận video thuật lại diễn biến câu chuyện của bộ phim từ đầu đến cuối. Loại bỏ các video chỉ ngồi bình luận/cảm nhận cá nhân không kể cốt truyện, video phân tích giả thuyết ngắn, phỏng vấn, hoặc ghép trailer giả danh phim mới.
3. NGƯỠNG TIN CẬY: Chấm điểm match_confidence từ 0 đến 100. Chỉ đặt >= 75 khi bạn chắc chắn đây đúng là bản tóm tắt cốt truyện của bộ phim này.

[DANH SÁCH ỨNG VIÊN YOUTUBE]
${JSON.stringify(candidatesPayload, null, 2)}`;
}

const RESPONSE_SCHEMA = {
  type: "ARRAY",
  items: {
    type: "OBJECT",
    properties: {
      video_id: { type: "STRING" },
      is_exact_movie_match: { type: "BOOLEAN" },
      is_full_plot_recap: { type: "BOOLEAN" },
      detected_language: { type: "STRING", enum: ["vi", "en", "other"] },
      match_confidence: { type: "INTEGER" },
      reason: { type: "STRING" },
    },
    required: [
      "video_id",
      "is_exact_movie_match",
      "is_full_plot_recap",
      "detected_language",
      "match_confidence",
      "reason",
    ],
  },
};

interface GeminiApiResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{ text?: string }>;
    };
  }>;
}

const DEFAULT_FALLBACK_MODELS = [
  "gemini-3.5-flash",
  "gemini-3.8-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
];

export async function verifyCandidatesWithGemini(
  profile: TmdbMovieProfile,
  candidates: YouTubeCandidate[],
  targetLang: RecapLanguage,
  geminiApiKey: string,
  geminiModel = "gemini-3.5-flash",
): Promise<Map<string, GeminiCandidateAssessment>> {
  const verifiedMap = new Map<string, GeminiCandidateAssessment>();
  if (candidates.length === 0) return verifiedMap;

  const prompt = buildVerificationPrompt(profile, candidates, targetLang);
  const modelChain = Array.from(new Set([geminiModel, ...DEFAULT_FALLBACK_MODELS]));

  let lastError: Error | null = null;
  for (const currentModel of modelChain) {
    const url = `${GEMINI_BASE_URL}/${encodeURIComponent(currentModel)}:generateContent`;
    const generationConfig: Record<string, unknown> = {
      temperature: 0.1,
      responseMimeType: "application/json",
      responseSchema: RESPONSE_SCHEMA,
    };
    if (!currentModel.includes("lite")) {
      generationConfig.thinkingConfig = { thinkingLevel: "LOW" };
    }

    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": geminiApiKey,
        },
        signal: AbortSignal.timeout(20_000),
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig,
        }),
      });

      if (res.ok) {
        const payload = (await res.json()) as GeminiApiResponse;
        const rawJson = payload.candidates?.[0]?.content?.parts?.[0]?.text ?? "[]";
        const parsed = JSON.parse(rawJson) as GeminiCandidateAssessment[];

        for (const item of parsed) {
          if (
            item.is_exact_movie_match &&
            item.is_full_plot_recap &&
            item.detected_language === targetLang &&
            item.match_confidence >= MIN_CONFIDENCE_SCORE
          ) {
            verifiedMap.set(item.video_id, item);
          }
        }
        return verifiedMap;
      }

      const errText = await res.text();
      lastError = new Error(
        `Gemini (${currentModel}) failed (${res.status}): ${errText.slice(0, 250)}`,
      );
      console.warn(`[Gemini] ${currentModel} returned ${res.status}, trying next fallback model...`);

      if (res.status === 401 || res.status === 403) {
        break;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      lastError = new Error(`Gemini (${currentModel}) request error: ${msg}`);
      console.warn(`[Gemini] ${currentModel} timed out/errored (${msg}), trying next fallback model...`);
    }
  }

  throw lastError ?? new Error("All Gemini fallback models failed");
}