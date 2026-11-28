import { GoogleGenAI } from "@google/genai";

const RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" },
    groups: {
      type: "array",
      items: {
        type: "object",
        properties: {
          a: { type: "number" },
          b: { type: "number" },
          freq: { type: "number" }
        },
        required: ["a", "b", "freq"],
        additionalProperties: false
      }
    }
  },
  required: ["title", "groups"],
  additionalProperties: false
};

const EXTRACTION_PROMPT = [
  "Bạn là trợ lý trích xuất dữ liệu thống kê Toán học 12 (mẫu số liệu ghép nhóm).",
  "Hãy đọc bảng tần số ghép nhóm trong ảnh và trả về đúng cấu trúc JSON theo schema.",
  "Quy tắc bắt buộc:",
  "1. Hỗ trợ cả bảng ngang (hàng khoảng nhóm phía trên, hàng tần số phía dưới) lẫn bảng dọc.",
  "2. Nhận diện mọi cách viết khoảng: [a; b), [a, b), a - b, hoặc 'Từ a đến dưới b'.",
  "3. Nhận diện mọi nhãn cột/hàng tần số như: 'Tần số', 'Số học sinh', 'Số nhân viên', 'Số lần', 'm_i', 'n_i', 'Số lượng'.",
  "4. Tự động bỏ qua cột/hàng 'Tổng', 'Tổng cộng', 'Cộng', 'n =', số thứ tự và toàn bộ chữ đề bài hoặc đáp án A/B/C/D xung quanh.",
  "5. Nếu ảnh có nhiều bảng (ví dụ M1 và M2), chỉ trích xuất bảng đầu tiên rõ ràng nhất (hoặc bảng nằm trong vùng chính giữa ảnh).",
  "6. Nếu ảnh KHÔNG chứa bảng số liệu ghép nhóm hợp lệ, trả về groups là mảng rỗng []."
].join("\n");

function jsonResponse(status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8"
    }
  });
}

async function extractWithGemini(ai, cleanBase64, mimeType) {
  const attempts = [];

  try {
    const interaction = await ai.interactions.create({
      model: "gemini-4-hydrogen",
      store: false,
      input: [
        { type: "text", text: EXTRACTION_PROMPT },
        { type: "image", data: cleanBase64, mime_type: mimeType }
      ],
      response_format: {
        type: "text",
        mime_type: "application/json",
        schema: RESPONSE_SCHEMA
      }
    });
    return (interaction?.output_text || "").trim();
  } catch (err) {
    attempts.push(`interactions(gemini-4-hydrogen): ${err?.message || err}`);
  }

  const fallbackModels = ["gemini-4-hydrogen", "gemini-3.5-flash-lite", "gemini-3-flash-preview"];
  for (const modelName of fallbackModels) {
    try {
      const response = await ai.models.generateContent({
        model: modelName,
        contents: [
          {
            role: "user",
            parts: [
              { text: EXTRACTION_PROMPT },
              { inlineData: { data: cleanBase64, mimeType } }
            ]
          }
        ],
        config: {
          responseMimeType: "application/json",
          responseJsonSchema: RESPONSE_SCHEMA
        }
      });
      return (response?.text || "").trim();
    } catch (err) {
      attempts.push(`generateContent(${modelName}): ${err?.message || err}`);
    }
  }

  throw new Error(attempts.join(" | "));
}

export default async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }
  if (req.method !== "POST") {
    return jsonResponse(405, {
      error: "Phương thức không hợp lệ. Vui lòng gửi yêu cầu POST JSON."
    });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || !apiKey.trim()) {
    return jsonResponse(500, {
      error: "Máy chủ chưa được cấu hình biến môi trường GEMINI_API_KEY trên Netlify."
    });
  }

  let body;
  try {
    body = await req.json();
  } catch {
    return jsonResponse(400, {
      error: "Dữ liệu gửi lên không phải JSON hợp lệ."
    });
  }

  const rawBase64 = typeof body?.imageBase64 === "string" ? body.imageBase64.trim() : "";
  const cleanBase64 = rawBase64.replace(/^data:[^;]+;base64,/, "");
  const mimeType = typeof body?.mimeType === "string" && body.mimeType.startsWith("image/")
    ? body.mimeType
    : "image/jpeg";

  if (!cleanBase64) {
    return jsonResponse(400, {
      error: "Thiếu dữ liệu ảnh (imageBase64) để phân tích."
    });
  }

  try {
    const ai = new GoogleGenAI({ apiKey });
    const rawText = (await extractWithGemini(ai, cleanBase64, mimeType))
      .replace(/^```json\s*/i, "")
      .replace(/```$/i, "")
      .trim();

    if (!rawText) {
      return jsonResponse(422, {
        error: "AI không trả về dữ liệu văn bản từ ảnh này. Vui lòng thử lại với ảnh rõ nét hơn."
      });
    }

    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return jsonResponse(422, {
        error: "Phản hồi từ AI không đúng định dạng JSON. Vui lòng thử chụp/khoanh lại sát bảng số liệu."
      });
    }

    const rawGroups = Array.isArray(parsed?.groups) ? parsed.groups : [];
    const validGroups = rawGroups
      .map((g) => ({
        a: Number(g?.a),
        b: Number(g?.b),
        freq: Number(g?.freq)
      }))
      .filter((g) =>
        Number.isFinite(g.a) &&
        Number.isFinite(g.b) &&
        g.a < g.b &&
        Number.isFinite(g.freq) &&
        g.freq >= 0
      );

    if (validGroups.length < 2) {
      return jsonResponse(422, {
        error: "Không tìm thấy bảng số liệu ghép nhóm hợp lệ (cần tối thiểu 2 nhóm) trong ảnh."
      });
    }

    return jsonResponse(200, {
      title: typeof parsed?.title === "string" ? parsed.title.trim() : "",
      groups: validGroups
    });
  } catch (err) {
    console.error("extract-table error:", err);
    const detail = String(err?.message || err || "").replace(/AIza[0-9A-Za-z_-]+/g, "***").slice(0, 140);
    return jsonResponse(500, {
      error: `Lỗi khi gọi Gemini API trên máy chủ Netlify (${detail || "kiểm tra GEMINI_API_KEY"}).`
    });
  }
};
