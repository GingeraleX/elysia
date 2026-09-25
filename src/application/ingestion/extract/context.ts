/**
 * Pass-1 context detection: reads the header of the first page and returns a
 * short label ("Studio Martelli 2024") used as the content prefix on every record.
 *
 * Both variants are best-effort: any failure yields an empty label rather than
 * failing the file.
 */
import { localAuthHeaders, loadGenAI, probeLocalEndpoint } from "./connection";
import { resolveCloudModel, resolveLocalEndpoint } from "../../../domain/inference/model-registry";

export async function detectGlobalContext(
  imageBase64: string,
  mimeType: string,
  googleApiKey: string,
  settings?: Record<string, unknown>,
): Promise<string> {
  const GoogleGenAI = await loadGenAI();
  if (!GoogleGenAI) return "";
  try {
    const ai = new GoogleGenAI({ apiKey: googleApiKey });
    const modelId = resolveCloudModel("base", settings) ?? resolveCloudModel("complex", settings);
    const result = await ai.models.generateContent({
      model: modelId,
      contents: [
        {
          role: "user",
          parts: [
            {
              text:
                "Analyze the header of this document. Identify Company Name and Year. " +
                "Reply with ONLY a short label (e.g. 'Studio Martelli 2024'). No explanation, no punctuation.",
            },
            { inlineData: { data: imageBase64, mimeType } },
          ],
        },
      ],
    });
    const label = (result.text ?? "").trim();
    // Accept only reasonably short, non-empty labels
    return label.length > 0 && label.length < 80 ? label : "";
  } catch {
    return "";
  }
}

/**
 * Local mode context detection — runs the same Pass-1 context detection
 * but via the local vision model (OCR slot :8083) with /no_think prefix.
 * Falls back to empty string on any error (non-fatal, like cloud version).
 */
export async function detectLocalContext(
  imageBase64: string,
  mimeType: string,
  settings?: Record<string, unknown>,
): Promise<string> {
  // Only a router has an OCR slot that can be down; a single-model server is
  // the reader itself, and the endpoint it was configured with is used as-is.
  const health = await probeLocalEndpoint(settings);
  if (health.isRouter && health.slots.ocr === false) return "";

  const visionUrl = resolveLocalEndpoint(settings).url;
  const visionModel = (settings?.LOCAL_OCR_MODEL as string) || "gemini-1.5-pro-vision";
  const dataUri = `data:${mimeType};base64,${imageBase64}`;

  try {
    const res = await fetch(visionUrl, {
      method: "POST",
      headers: localAuthHeaders(settings),
      body: JSON.stringify({
        model: visionModel,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: "/no_think\nAnalyze the header of this document. Identify Company Name and Year. Reply with ONLY a short label (e.g. 'Studio Martelli 2024'). No explanation, no punctuation.",
              },
              { type: "image_url", image_url: { url: dataUri } },
            ],
          },
        ],
        temperature: 0.0,
        max_tokens: 128,
      }),
      signal: AbortSignal.timeout(15_000), // 15s timeout for context detection
    });

    if (!res.ok) return "";
    const data = (await res.json()) as Record<string, unknown>;
    const label = (
      (data as { choices?: { message?: { content?: string } }[] })?.choices?.[0]?.message
        ?.content ?? ""
    ).trim();
    return label.length > 0 && label.length < 80 ? label : "";
  } catch {
    return "";
  }
}
