/**
 * AI Recovery — Reactive Network failover callback -> live LLM recovery decision.
 * The on-chain Reactive failover callback is the trigger event; a real Gemini call
 * reasons over RPC-verified evidence and picks the safe resume point. A deterministic
 * guardrail validates the model's action against the checkpoint before execution.
 */
import { createHash } from "crypto";
import { kvGet, kvSet } from "./db.js";
import { generateGeminiText, loadGeminiConfig, ProviderCallError } from "./gemini.js";

export type RecoveryAction = "RESUME_FROM_ATTESTATION" | "RESUME_FROM_MINT" | "RESUME_FROM_DELIVERY" | "ABORT_AND_REFUND";

export interface AiRecoveryDecision {
  action: RecoveryAction;
  doubleBurnPrevented: boolean;
  reasoning: string;
  model: string;
  latencyMs: number;
  triggeredByTx?: string;
  decisionHash: string;
  decidedBy: "AI_MODEL_DECIDED" | "FALLBACK";
  guardrailOverride?: boolean;
  at: string;
}

export interface RecoveryEvidence {
  taskId: string;
  checkpointStage: string;
  burnTx?: string;
  burnConfirmedOnchain: boolean;
  attestationComplete: boolean;
  mintConfirmedOnchain: boolean;
  deliveryConfirmedOnchain: boolean;
  primaryStrikes?: number;
  taskStatusOnchain: string;
  callbackTx?: string;
}

const VALID: RecoveryAction[] = ["RESUME_FROM_ATTESTATION", "RESUME_FROM_MINT", "RESUME_FROM_DELIVERY", "ABORT_AND_REFUND"];

/** Deterministic floor — the safest correct resume point for a checkpoint stage, used for
    guardrail clamping and as the labeled fallback when the model API itself fails. */
export function deterministicAction(ev: RecoveryEvidence): RecoveryAction {
  if (ev.deliveryConfirmedOnchain) return "RESUME_FROM_DELIVERY";
  if (ev.mintConfirmedOnchain) return "RESUME_FROM_DELIVERY";
  if (ev.attestationComplete) return "RESUME_FROM_MINT";
  if (ev.burnConfirmedOnchain) return "RESUME_FROM_ATTESTATION";
  return "ABORT_AND_REFUND";
}

/** Guardrail: an action is only valid if the on-chain evidence supports it. */
export function actionValid(action: RecoveryAction, ev: RecoveryEvidence): boolean {
  switch (action) {
    case "RESUME_FROM_ATTESTATION": return ev.burnConfirmedOnchain;
    case "RESUME_FROM_MINT": return ev.burnConfirmedOnchain;
    case "RESUME_FROM_DELIVERY": return ev.mintConfirmedOnchain || ev.attestationComplete;
    case "ABORT_AND_REFUND": return !ev.burnConfirmedOnchain;
  }
}

export async function decideRecovery(ev: RecoveryEvidence): Promise<AiRecoveryDecision> {
  const model = process.env.GEMINI_RECOVERY_MODEL || "google/gemini-2.5-flash";
  const at = new Date().toISOString();
  const floor = deterministicAction(ev);
  const evidenceBlock = [
    `escrow task status on-chain: ${ev.taskStatusOnchain}`,
    `primary agent strikes on-chain: ${ev.primaryStrikes ?? "unknown"}`,
    `execution checkpoint stage: ${ev.checkpointStage}`,
    `burn tx: ${ev.burnTx ?? "none"} — receipt confirmed on Base Sepolia: ${ev.burnConfirmedOnchain}`,
    `circle iris attestation complete: ${ev.attestationComplete}`,
    `mint confirmed on destination chain: ${ev.mintConfirmedOnchain}`,
    `recipient delivery confirmed on destination chain: ${ev.deliveryConfirmedOnchain}`,
  ].join("\n");
  const prompt = `You are the recovery controller for a cross-chain USDC bridge executed by autonomous agents, resuming after a Reactive Network on-chain failover callback handed the task from the crashed Primary to the Backup agent.\n\nRPC-verified evidence for task #${ev.taskId}:\n${evidenceBlock}\n\nThe single most important invariant: never burn twice — a second depositForBurn of already-burned funds would lock value in CCTP forever. Choose exactly one recovery action:\n- RESUME_FROM_ATTESTATION: burn is confirmed on-chain but no attestation yet — wait for Iris, never re-burn\n- RESUME_FROM_MINT: attestation complete but mint not confirmed — submit receiveMessage/mint only\n- RESUME_FROM_DELIVERY: mint confirmed — only the recipient delivery/submit remains\n- ABORT_AND_REFUND: burn is NOT confirmed on-chain — nothing moved, safest is to abort\n\nReply with strict JSON only: {"action": "...", "doubleBurnPrevented": true|false, "reasoning": "1-2 concise technical sentences in crisp professional English referencing the verified checkpoint"} evidence=${evidenceBlock}`;

  const started = Date.now();
  let decided: { action: RecoveryAction; doubleBurnPrevented: boolean; reasoning: string } | null = null;
  // note: assigned inside parseInto closure — TS narrowing is reset at usage sites below
  let raw = "";
  const parseInto = (text: string): void => {
    try {
      const parsed = JSON.parse(text.replace(/^```(?:json)?|```$/gim, "").trim()) as { action?: string; doubleBurnPrevented?: boolean; reasoning?: string };
      if (parsed.action && VALID.includes(parsed.action as RecoveryAction)) {
        const d = { action: parsed.action as RecoveryAction, doubleBurnPrevented: parsed.doubleBurnPrevented !== false, reasoning: String(parsed.reasoning ?? "").slice(0, 400) };
        decided = d;
      }
    } catch { /* non-JSON reply */ }
  };
  try {
    // Primary path: NEAR AI Cloud (OpenAI-compatible) — the production-proven provider in this stack.
    const nearKey = (process.env.NEAR_AI_API_KEY ?? "").trim();
    const nearBase = (process.env.NEAR_AI_BASE_URL ?? "https://cloud-api.near.ai/v1").replace(/\/+$/, "");
    if (nearKey) {
      const res = await fetch(`${nearBase}/chat/completions`, {
        method: "POST",
        signal: AbortSignal.timeout(8_000),
        headers: { "content-type": "application/json", authorization: `Bearer ${nearKey}` },
        body: JSON.stringify({
          model: "google/gemini-2.5-flash", temperature: 0, max_tokens: 2000,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: "You output strict JSON only, no markdown fences." },
            { role: "user", content: prompt },
          ],
        }),
      });
      if (res.ok) {
        const j = (await res.json()) as { choices?: { message?: { content?: string } }[] };
        raw = j.choices?.[0]?.message?.content ?? "";
        parseInto(raw);
      }
    }
    if (!decided) {
      // Secondary path: direct Gemini API when configured.
      const cfg = { ...loadGeminiConfig(process.env), model, timeoutMs: 8_000 };
      raw = await generateGeminiText(cfg, [
        { role: "system", content: "You output strict JSON only, no markdown fences." },
        { role: "user", content: prompt },
      ], 400, true);
      parseInto(raw);
    }
  } catch (e) {
    if (!(e instanceof ProviderCallError)) raw = raw || String(e);
  }
  const latencyMs = Date.now() - started;
  const decisionHash = createHash("sha256").update(prompt + "\n---\n" + (raw || "no-response")).digest("hex");

  const finalDecided = decided as { action: RecoveryAction; doubleBurnPrevented: boolean; reasoning: string } | null;
  if (!finalDecided) {
    return { action: floor, doubleBurnPrevented: ev.burnConfirmedOnchain, reasoning: `Deterministic resume from verified checkpoint ${ev.checkpointStage} (model unavailable within 8s timeout).`, model, latencyMs, triggeredByTx: ev.callbackTx, decisionHash, decidedBy: "FALLBACK", at };
  }
  // Deterministic guardrail: clamp an unsafe model choice to the evidence-supported floor.
  if (!actionValid(finalDecided.action, ev)) {
    return { ...finalDecided, action: floor, guardrailOverride: true, reasoning: `${finalDecided.reasoning} [guardrail: model chose an action unsupported by on-chain evidence; clamped to ${floor}]`, model, latencyMs, triggeredByTx: ev.callbackTx, decisionHash, decidedBy: "AI_MODEL_DECIDED", at };
  }
  return { ...finalDecided, doubleBurnPrevented: ev.burnConfirmedOnchain ? true : finalDecided.doubleBurnPrevented, model, latencyMs, triggeredByTx: ev.callbackTx, decisionHash, decidedBy: "AI_MODEL_DECIDED", at };
}

export async function saveRecovery(taskId: string, d: AiRecoveryDecision): Promise<void> {
  await kvSet(`airec:${taskId}`, JSON.stringify(d));
}
export async function loadRecovery(taskId: string): Promise<AiRecoveryDecision | null> {
  const raw = await kvGet(`airec:${taskId}`);
  if (!raw) return null;
  try { return JSON.parse(raw) as AiRecoveryDecision; } catch { return null; }
}
