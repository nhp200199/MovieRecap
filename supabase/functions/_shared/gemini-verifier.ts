import type {
  GeminiCandidateAssessment,
  TmdbMovieProfile,
  YouTubeCandidate,
} from "./types.ts";

const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/models";
const MIN_CONFIDENCE_SCORE = 70;

// Danh sách xoay vòng đa model Flash / Flash-Lite miễn phí để tận dụng pool RPD riêng của từng model
const DEFAULT_FALLBACK_MODELS = [
  "gemini-3.5-flash",
  "gemini-3.8-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite",
];

// Ghi nhớ model đã chạm trần quota (429) trong phiên chạy để bỏ qua nhanh ở các phim tiếp theo
const exhaustedModelsInRun = new Set<string>();

function buildDescriptionExcerpt(description: string): string {
  const clean = description.replace(/\s+/g, " ").trim();
  if (clean.length <= 800) return clean;
  return `${clean.slice(0, 550)} ... ${clean.slice(-250)}`;
}

function buildBilingualVerificationPrompt(
  profile: TmdbMovieProfile,
  candidates: YouTubeCandidate[],
): string {
  const castLine =
    profile.topCast.length > 0
      ? profile.topCast.join(", ")
      : "Không có dữ liệu diễn viên";
  const directorLine = profile.director ? `Đạo diễn: ${profile.director} | ` : "";

  const candidatesPayload = candidates.map((c) => ({
    video_id: c.videoId,
    search_lang_hint: c.searchLang,
    title: c.title,
    channel_title: c.channelTitle,
    duration_minutes: Math.round((c.durationSeconds / 60) * 10) / 10,
    tags: c.tags.slice(0, 12),
    description_excerpt: buildDescriptionExcerpt(c.description),
  }));

  return `Bạn là bộ kiểm định và phân loại dữ liệu điện ảnh chính xác cao. Nhiệm vụ của bạn là đối chiếu danh sách video YouTube ứng viên (gồm cả Tiếng Việt và Tiếng Anh) với Hồ sơ phim chuẩn từ TMDB để phân loại chính xác video nào là TÓM TẮT CỐT TRUYỆN ("recap") hoặc ĐÁNH GIÁ / PHÂN TÍCH ("review") của ĐÚNG bộ phim này.

[HỒ SƠ PHIM CHUẨN TMDB]
- Tên Tiếng Việt: ${profile.titleVi ?? "(Chưa có)"}
- Tên Tiếng Anh: ${profile.titleEn ?? "(Chưa có)"}
- Tên gốc: ${profile.originalTitle} (${profile.originalLanguage})
- Năm phát hành: ${profile.releaseYear} (${profile.releaseDate})
- ${directorLine}Diễn viên/Nhân vật chính: ${castLine}
- Tóm tắt nội dung gốc (Overview): ${profile.overview}

[QUY TẮC KIỂM ĐỊNH & PHÂN LOẠI]
1. ĐÚNG PHIM & ĐÚNG PHẦN (is_exact_movie_match):
   - Video phải nói về ĐÚNG bộ phim phát hành năm ${profile.releaseYear} ở trên.
   - Đặt false nếu video nói về phần khác (VD: Phần 1 thay vì Phần 2), bản remake năm khác, phim dài tập trùng tên, hoặc video tổng hợp "Top 5/Top 10 phim".
   - Lưu ý: Nhiều kênh Việt Nam đặt tiêu đề giật tít câu view (không ghi tên phim hay năm trên tiêu đề) nhưng có tình tiết/tên nhân vật khớp với Overview hoặc ghi tên phim ở cuối mô tả/tags — hãy đối chiếu kỹ trước khi loại.
2. PHÂN LOẠI NỘI DUNG (content_type):
   - "recap": Video kể lại / tóm tắt diễn biến cốt truyện bộ phim (BAO GỒM cả các kênh Việt Nam đặt tiêu đề "Review Phim ..." nhưng thực chất là kể lại cốt truyện từ đầu đến cuối).
   - "review": Video đánh giá, phê bình, nhận xét, chấm điểm, có nên xem không, phân tích chuyên sâu, hoặc giải thích ý nghĩa/kết phim (ví dụ phong cách Phê Phim, Chris Stuckmann, Jeremy Jahns, video essay).
   - "other": Trailer, nhạc phim, hậu trường, phỏng vấn, reaction đơn thuần, clip cắt lẻ 1 cảnh, phim lậu chiếu nguyên bản full, hoặc sai phim.
3. NGÔN NGỮ (detected_language):
   - "vi" nếu video thuyết minh/bình luận bằng Tiếng Việt, "en" nếu bằng Tiếng Anh, "other" cho ngôn ngữ khác.
4. NGƯỠNG TIN CẬY (match_confidence):
   - Chấm từ 0 đến 100. Đặt >= 70 khi bạn tin chắc video đúng là bộ phim này và thuộc loại "recap" hoặc "review".

[DANH SÁCH ỨNG VIÊN YOUTUBE (VI + EN)]
${JSON.stringify(candidatesPayload, null, 2)}`;
}

const RESPONSE_SCHEMA = {
  type: "ARRAY",
  items: {
    type: "OBJECT",
    properties: {
      video_id: { type: "STRING" },
      is_exact_movie_match: { type: "BOOLEAN" },
      content_type: { type: "STRING", enum: ["recap", "review", "other"] },
      detected_language: { type: "STRING", enum: ["vi", "en", "other"] },
      match_confidence: { type: "INTEGER" },
      reason: { type: "STRING" },
    },
    required: [
      "video_id",
      "is_exact_movie_match",
      "content_type",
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

export async function verifyBilingualCandidatesWithGemini(
  profile: TmdbMovieProfile,
  candidates: YouTubeCandidate[],
  geminiApiKey: string,
  geminiModel = "gemini-3.5-flash",
): Promise<Map<string, GeminiCandidateAssessment>> {
  const verifiedMap = new Map<string, GeminiCandidateAssessment>();
  if (candidates.length === 0) return verifiedMap;

  const prompt = buildBilingualVerificationPrompt(profile, candidates);
  const allModels = Array.from(new Set([geminiModel, ...DEFAULT_FALLBACK_MODELS]));
  const activeModels = allModels.filter((m) => !exhaustedModelsInRun.has(m));
  const modelChain = activeModels.length > 0 ? activeModels : allModels;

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
        signal: AbortSignal.timeout(25_000),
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
            (item.content_type === "recap" || item.content_type === "review") &&
            (item.detected_language === "vi" || item.detected_language === "en") &&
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

      if (res.status === 429) {
        exhaustedModelsInRun.add(currentModel);
        console.warn(`[Gemini] ${currentModel} hit 429 quota/rate limit; switching to next model...`);
      } else {
        console.warn(`[Gemini] ${currentModel} returned ${res.status}; trying next fallback model...`);
      }

      if (res.status === 401 || res.status === 403) {
        break;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      lastError = new Error(`Gemini (${currentModel}) request error: ${msg}`);
      console.warn(`[Gemini] ${currentModel} timed out/errored (${msg}); trying next fallback model...`);
    }
  }

  throw lastError ?? new Error("All Gemini fallback models failed");
}