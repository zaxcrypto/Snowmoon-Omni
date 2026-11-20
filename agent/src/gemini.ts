export type ProviderFailureKind = "unreachable" | "rate-limited" | "empty" | "unsupported-model" | "rejected";

export class ProviderCallError extends Error {
  constructor(
    readonly kind: ProviderFailureKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "ProviderCallError";
  }
}

export interface GeminiMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface GeminiConfig {
  apiKey: string;
  model: string;
  timeoutMs: number;
}

export function loadGeminiConfig(env: NodeJS.ProcessEnv): GeminiConfig {
  return {
    apiKey: (env.GEMINI_API_KEY ?? "").trim(),
    model: env.GEMINI_FLASH_MODEL || "gemini-3.8-flash",
    timeoutMs: Number(env.GEMINI_TIMEOUT_MS) || 90_000,
  };
}

function unsupportedModel(status: number, message: string): boolean {
  return (status === 400 || status === 404) && /model.{0,30}(not found|unsupported|invalid|does not exist)|(?:not found|unsupported|invalid).{0,30}model/i.test(message);
}

export async function generateGeminiText(
  config: GeminiConfig,
  messages: GeminiMessage[],
  maxOutputTokens: number,
  jsonMode = false,
  signal?: AbortSignal,
): Promise<string> {
  if (!config.apiKey) throw new ProviderCallError("rejected", "GEMINI_API_KEY not set");
  const system = messages.find((message) => message.role === "system")?.content;
  const contents = messages
    .filter((message) => message.role !== "system")
    .map((message) => ({ role: message.role === "assistant" ? "model" : "user", parts: [{ text: message.content }] }));
  const requestSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(config.timeoutMs)])
    : AbortSignal.timeout(config.timeoutMs);
  let response: Response;
  try {
    response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.model)}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": config.apiKey },
      body: JSON.stringify({
        contents,
        ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
        generationConfig: {
          maxOutputTokens,
          temperature: 0.1,
          thinkingConfig: { thinkingBudget: 128 },
          ...(jsonMode ? { responseMimeType: "application/json" } : {}),
        },
      }),
      signal: requestSignal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new ProviderCallError("unreachable", `Gemini request failed: ${message}`);
  }

  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300);
    const message = `Gemini HTTP ${response.status}${detail ? `: ${detail}` : ""}`;
    if (response.status === 429) throw new ProviderCallError("rate-limited", message, response.status);
    if (response.status >= 500 || response.status === 408) throw new ProviderCallError("unreachable", message, response.status);
    if ((response.status < 500 && unsupportedModel(response.status, detail)) || /(?:unknown|unsupported|invalid|not found).{0,30}model|model.{0,30}(?:unknown|unsupported|invalid|not found)/i.test(detail)) {
      throw new ProviderCallError("unsupported-model", message, response.status);
    }
    throw new ProviderCallError("rejected", message, response.status);
  }

  let json: {
    candidates?: { content?: { parts?: { text?: string }[] } }[];
    promptFeedback?: { blockReason?: string };
  };
  try {
    json = await response.json() as typeof json;
  } catch {
    throw new ProviderCallError("rejected", "Gemini returned invalid JSON");
  }
  const content = json.candidates?.[0]?.content?.parts?.map((part) => part.text ?? "").join("").trim();
  if (!content) {
    const reason = json.promptFeedback?.blockReason;
    throw new ProviderCallError("empty", `Gemini returned empty text${reason ? ` (${reason})` : ""}`);
  }
  return content;
}
