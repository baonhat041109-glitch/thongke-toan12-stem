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
        required: ["a", "b", "freq"]
      }
    }
  },
  required: ["title", "groups"]
};

const EXTRACTION_PROMPT = [
  "Đọc bảng tần số ghép nhóm Toán 12 trong ảnh và trả về JSON đúng schema.",
  "Hỗ trợ bảng ngang, bảng dọc, [a; b), a - b, 'Từ a đến dưới b'.",
  "Bỏ qua cột/hàng Tổng, STT, chữ đề bài và đáp án A/B/C/D.",
  "Nếu có nhiều bảng (M1, M2), chỉ lấy bảng đầu tiên rõ nhất."
].join(" ");

function jsonResponse(status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8"
    }
  });
}

async function extractWithGemini(apiKey, cleanBase64, mimeType) {
  const attempts = [];
  const candidates = [
    { name: "gemini-3.1-flash-lite-preview", extraConfig: { thinkingConfig: { thinkingLevel: "minimal" } } },
    { name: "gemini-3.1-pro-preview", extraConfig: { thinkingConfig: { thinkingLevel: "low" } } },
    { name: "gemini-3-flash-preview", extraConfig: { thinkingConfig: { thinkingLevel: "minimal" } } }
  ];

  for (const candidate of candidates) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4500);
    try {
      const resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${candidate.name}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: ctrl.signal,
          body: JSON.stringify({
            contents: [
              {
                role: "user",
                parts: [
                  { text: EXTRACTION_PROMPT },
                  { inlineData: { mimeType, data: cleanBase64 } }
                ]
              }
            ],
            generationConfig: {
              temperature: 0,
              responseMimeType: "application/json",
              responseSchema: RESPONSE_SCHEMA,
              ...candidate.extraConfig
            }
          })
        }
      );
      const json = await resp.json().catch(() => null);
      if (resp.ok) {
        const text = (json?.candidates?.[0]?.content?.parts?.[0]?.text || "").trim();
        if (text) return text;
        attempts.push(`${candidate.name}: empty text`);
      } else {
        const msg = json?.error?.message || `HTTP ${resp.status}`;
        attempts.push(`${candidate.name}: ${msg}`);
        if (resp.status === 401 || resp.status === 403 || /API key/i.test(msg)) {
          break;
        }
      }
    } catch (err) {
      attempts.push(`${candidate.name}: ${err?.name === "AbortError" ? "timeout 4.5s" : (err?.message || err)}`);
    } finally {
      clearTimeout(timer);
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
    const rawText = (await extractWithGemini(apiKey, cleanBase64, mimeType))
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
