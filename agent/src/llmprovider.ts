/**
 * OpenAI-compatible LLM provider resolution.
 *
 * Every chat-completions call site in the agent (intent parsing, repo audits, AI recovery,
 * chat routing) resolves its provider through this module instead of reading NEAR_AI_API_KEY
 * directly, so a deployment can run on any of three key types with zero code changes:
 *
 *   1. NEAR_AI_API_KEY  → NEAR AI Cloud (the production-proven path; model ids carry the google/ prefix)
 *   2. OPENAI_API_KEY   → OpenAI platform
 *   3. GEMINI_API_KEY   → Google's OpenAI-compatible endpoint
 *      (https://generativelanguage.googleapis.com/v1beta/openai — bare model ids like gemini-2.5-flash)
 *
 * Resolution is pure and env-injected for deterministic tests.
 */

export type LlmProviderKind = "near" | "openai" | "gemini";

export interface LlmProvider {
  kind: LlmProviderKind;
  apiKey: string;
  /** Base URL without trailing slash; append `/chat/completions`. */
  baseUrl: string;
}

export const GEMINI_OPENAI_COMPAT_BASE = "https://generativelanguage.googleapis.com/v1beta/openai";

export function resolveLlmProvider(env: NodeJS.ProcessEnv): LlmProvider | null {
  const nearKey = (env.NEAR_AI_API_KEY ?? "").trim();
  if (nearKey) {
    return {
      kind: "near",
      apiKey: nearKey,
      baseUrl: (env.NEAR_AI_BASE_URL || "https://cloud-api.near.ai/v1").replace(/\/+$/, ""),
    };
  }
  const openAiKey = (env.OPENAI_API_KEY ?? "").trim();
  if (openAiKey) {
    return {
      kind: "openai",
      apiKey: openAiKey,
      baseUrl: (env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, ""),
    };
  }
  const geminiKey = (env.GEMINI_API_KEY ?? "").trim();
  if (geminiKey) {
    return { kind: "gemini", apiKey: geminiKey, baseUrl: GEMINI_OPENAI_COMPAT_BASE };
  }
  return null;
}

/**
 * The fast/cheap model id for a provider — used by intent parsing, extraction and chat routing.
 * Explicit env overrides always win (the operator owns model choice); defaults follow the
 * provider's naming scheme because NEAR-namespaced ids are meaningless off-NEAR.
 */
export function compatFastModel(env: NodeJS.ProcessEnv, kind: LlmProviderKind): string {
  if ((env.NEAR_AI_FAST_MODEL ?? "").trim() && kind === "near") return env.NEAR_AI_FAST_MODEL!.trim();
  if (kind === "near") return "google/gemini-2.5-flash";
  if (kind === "gemini") return (env.GEMINI_OPENAI_MODEL ?? "").trim() || "gemini-2.5-flash";
  return (env.OPENAI_FAST_MODEL ?? "").trim() || "gpt-4o-mini";
}

/**
 * Provider-appropriate defaults for the audit tier ladder. Env overrides win regardless of provider.
 * For NEAR the mainnet ladder keeps its original economics (deepseek standard, claude deep) and the
 * testnet guarantee routes every tier to free Gemini exactly as before — this function only ADDS
 * ladders for the openai/gemini providers without changing NEAR behavior.
 */
export function compatTierModels(
  env: NodeJS.ProcessEnv,
  kind: LlmProviderKind,
  testnet: boolean,
): { FAST_SCAN: string; STANDARD_AUDIT: string; DEEP_REASONING: string; specialist: string } {
  const defaults = kind === "near"
    ? testnet
      ? { FAST_SCAN: "google/gemini-2.5-flash", STANDARD_AUDIT: "google/gemini-2.5-flash", DEEP_REASONING: "google/gemini-2.5-flash", specialist: "google/gemini-2.5-pro" }
      : { FAST_SCAN: "google/gemini-2.5-flash", STANDARD_AUDIT: "deepseek/deepseek-v3.2", DEEP_REASONING: "anthropic/claude-sonnet-4-5", specialist: "anthropic/claude-sonnet-4-5" }
    : kind === "gemini"
      ? { FAST_SCAN: "gemini-2.5-flash", STANDARD_AUDIT: "gemini-2.5-flash", DEEP_REASONING: "gemini-2.5-flash", specialist: "gemini-2.5-pro" }
      : { FAST_SCAN: "gpt-4o-mini", STANDARD_AUDIT: "gpt-4o", DEEP_REASONING: "gpt-4o", specialist: "gpt-4o" };
  const out = {
    FAST_SCAN: (env.NEAR_AI_FAST_MODEL ?? "").trim() || defaults.FAST_SCAN,
    STANDARD_AUDIT: (env.NEAR_AI_STANDARD_MODEL ?? "").trim() || defaults.STANDARD_AUDIT,
    DEEP_REASONING: (env.NEAR_AI_DEEP_MODEL ?? "").trim() || defaults.DEEP_REASONING,
    specialist: (env.NEAR_AI_SPECIALIST_MODEL ?? "").trim() || defaults.specialist,
  };
  // Hard guarantee (NEAR testnet only): env overrides can never route testnet work to a non-Gemini model.
  if (kind === "near" && testnet) {
    for (const key of ["FAST_SCAN", "STANDARD_AUDIT", "DEEP_REASONING"] as const) {
      if (!out[key].startsWith("google/")) out[key] = "google/gemini-2.5-flash";
    }
    if (!out.specialist.startsWith("google/")) out.specialist = "google/gemini-2.5-pro";
  }
  return out;
}

/** Short human label for boot logging. */
export function providerLabel(kind: LlmProviderKind): string {
  return kind === "near" ? "NEAR AI Cloud" : kind === "openai" ? "OpenAI" : "Gemini (OpenAI-compatible endpoint)";
}
