
/**
 * Natural-language automation-rule intent: detects "when X happens, do Y automatically"
 * phrasing and extracts structured rule parameters with the fast Gemini model.
 * Pure extraction — never moves funds; rule creation itself goes through ruleEngine validation.
 */

import { resolveLlmProvider, compatFastModel } from "./llmprovider.js";

export function looksLikeAutomation(message: string): boolean {
  const m = message.toLowerCase();
  const hasTriggerWord = /\b(when|whenever|every time|each time|once|if|automatically)\b/.test(m) || /auto[- ]?sweep/.test(m);
  const hasCondition = /\b(usdc|balance|deposit|arrives?|lands?|receives?|passes|reaches|crosses|hits?|exceeds?|above|over|income|incoming|excess|threshold)\b/.test(m);
  const hasAction = /\b(bridge|send|transfer|move|forward|pay|sweep)\b/.test(m);
  // "Split incoming deposit: keep X% … bridge Y% …" is a persistent routing rule even without a trigger word.
  const splitRule = /\bsplit\b/.test(m) && /\b(deposit|incoming)\b/.test(m) && /%/.test(m);
  return (hasTriggerWord && hasCondition && hasAction) || splitRule;
}

export interface AutomationExtraction {
  isAutomation: boolean;
  triggerType?: "BALANCE_ABOVE" | "INCOMING_TRANSFER_ABOVE";
  thresholdAmount?: string;
  actionType?: "BRIDGE_AND_SEND" | "DIRECT_TRANSFER";
  amountMode?: "FIXED_AMOUNT" | "EXCESS_ABOVE_THRESHOLD" | "FULL_BALANCE" | "DEPOSIT_AMOUNT";
  fixedAmount?: string | null;
  recipientInput?: string;
  splits?: {
    percent: number;
    action: "RETAIN" | "DIRECT_TRANSFER" | "BRIDGE_AND_SEND";
    recipientInput?: string;
    dst?: "base-sepolia" | "unichain-sepolia";
  }[];
  mode?: "ONE_TIME" | "RECURRING";
  sourceChain?: "base-sepolia" | "unichain-sepolia";
  notifyTelegram?: boolean;
  notifyEmail?: boolean;
  /** Optional deposit-sender restriction — a 0x address or ENS name exactly as written; null/absent means ANY sender may trigger. */
  senderFilter?: string | null;
  missing?: string[];
}

export async function extractAutomationRule(message: string): Promise<AutomationExtraction | null> {
  const provider = resolveLlmProvider(process.env);
  if (!provider) return null;
  const nearBase = provider.baseUrl;
  const nearKey = provider.apiKey;
  const system = "You extract autonomous wallet automation rules from user messages for a USDC wallet on Base Sepolia testnet. Return strict JSON only, never prose.";
  const prompt = `Message: """${message.slice(0, 2000)}"""

Extract into this exact JSON shape:
{
  "isAutomation": boolean,
  "triggerType": "BALANCE_ABOVE" or "INCOMING_TRANSFER_ABOVE",
  "thresholdAmount": decimal string in USDC,
  "actionType": "BRIDGE_AND_SEND" or "DIRECT_TRANSFER",
  "amountMode": "FIXED_AMOUNT" or "EXCESS_ABOVE_THRESHOLD" or "FULL_BALANCE" or "DEPOSIT_AMOUNT",
  "fixedAmount": decimal string or null,
  "recipientInput": destination 0x address or ENS name exactly as written or null,
  "splits": null or an array of 2-8 legs shaped {"percent": number, "action": "RETAIN"|"DIRECT_TRANSFER"|"BRIDGE_AND_SEND", "recipientInput": "0x... or ENS or null", "dst": "base-sepolia"|"unichain-sepolia"|null},
  "mode": "ONE_TIME" or "RECURRING",
  "sourceChain": "base-sepolia" or "unichain-sepolia",
  "notifyTelegram": boolean,
  "notifyEmail": boolean,
  "senderFilter": null or the sender restriction exactly as written (0x address or ENS name),
  "missing": array listing any of ["thresholdAmount","fixedAmount","recipientInput"] genuinely absent from the message
}

Rules:
- isAutomation is true only when the user wants a persistent FUTURE rule that fires automatically when a condition hits, not an immediate one-time transfer.
- BALANCE_ABOVE fires when total wallet balance passes the threshold; INCOMING_TRANSFER_ABOVE fires when a single deposit of at least the threshold arrives. Default BALANCE_ABOVE unless the user clearly describes a single incoming payment.
- BRIDGE_AND_SEND moves funds cross-chain to Unichain Sepolia and delivers to the recipient; DIRECT_TRANSFER sends same-chain on Base Sepolia. Default BRIDGE_AND_SEND when "bridge" is mentioned, DIRECT_TRANSFER for plain same-chain sends.
- If a specific amount to move is stated, use FIXED_AMOUNT with that amount in fixedAmount. "Everything" or "all" means FULL_BALANCE. "The excess" or "whatever is above" means EXCESS_ABOVE_THRESHOLD. For a rule that explicitly routes/splits the incoming deposit itself, use DEPOSIT_AMOUNT.
- When the user asks for a percentage split, populate splits and make percentages total exactly 100. Use RETAIN for the portion kept in the SnowMoon wallet on the source chain. Use BRIDGE_AND_SEND for portions bridged cross-chain. recipientInput may be null only when it clearly means the owner's own SnowMoon wallet; otherwise preserve the exact 0x/ENS recipient.
- CRITICAL even-split rule: when one percentage portion is divided among multiple recipients ("bridge 70% ... and split it between vitalik.eth and my backup wallet", "split 50% to A and 50% to B shared by two wallets"), you MUST emit one leg PER RECIPIENT with the percentage divided equally. Example: "keep 30% on Base, bridge 70% to Unichain and split it between vitalik.eth and my backup wallet" produces exactly three legs: {"percent":30,"action":"RETAIN"}, {"percent":35,"action":"BRIDGE_AND_SEND","recipientInput":"vitalik.eth"}, {"percent":35,"action":"BRIDGE_AND_SEND","recipientInput":"my backup wallet"} — never a single 70% leg carrying two recipients.
- Recipient aliases: "self", "myself", "me", "my wallet", "my backup wallet", "backup wallet" and similar phrasing all mean the owner's own SnowMoon wallet — copy them verbatim into recipientInput exactly as written (they are resolved downstream); never treat them as a missing external recipient and never invent a 0x address for them.
- ONE_TIME unless the user says recurring, ongoing, or every time.
- sourceChain: the chain whose USDC balance/deposits the rule watches. Default "base-sepolia" unless the user explicitly names Unichain as the source (e.g. "when my Unichain USDC reaches...", "bridge from Unichain to Base").
- BRIDGE_AND_SEND bridges in the direction implied by the source chain: base-sepolia source delivers on Unichain Sepolia, unichain-sepolia source delivers on Base Sepolia.
- notifyTelegram / notifyEmail: true by default; false ONLY when the user explicitly opts out for this rule (e.g. "no telegram notifications", "don't notify me").
- senderFilter: null by default — deposits from ANY address trigger the rule. Set it ONLY when the user explicitly restricts WHICH sender the deposit must come from, e.g. "when I receive 1 USDC from 0x1234…", "only when funds arrive from vitalik.eth…", "if my employer 0xabc… pays me". Copy the exact 0x address or ENS name as written. Phrasing like "when I receive USDC" or "when anyone sends me money" means no restriction — keep it null. Never confuse the sender (who pays in) with the recipient (where funds go out).`;
  try {
    const res = await fetch(`${nearBase}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${nearKey}` },
      body: JSON.stringify({
        model: process.env.AUTOMATION_EXTRACT_MODEL || compatFastModel(process.env, provider.kind),
        temperature: 0,
        max_tokens: 900,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: system },
          { role: "user", content: prompt },
        ],
      }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const text = (data.choices?.[0]?.message?.content ?? "").trim();
    if (!text) return null;
    const parsed = JSON.parse(text.replace(/```json|```/g, "").trim()) as AutomationExtraction;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/** True when a recipient phrase clearly means the owner's own SnowMoon wallet rather than an external recipient. */
export function isSelfRecipientAlias(input: string): boolean {
  const v = input.trim().toLowerCase().replace(/\s+/g, " ");
  if (!v) return true;
  return /^(me|myself|self|my wallet|my own wallet|own wallet|my snowmoon wallet|snowmoon wallet|my backup wallet|backup wallet|my backup|the backup wallet|my circle wallet|circle wallet|owner wallet|the owner'?s wallet|myself'?s wallet)$/.test(v)
    || /^(my|my own|the owner'?s|owner) (wallet|backup wallet|snowmoon wallet)$/.test(v);
}

/**
 * Expands legs phrased as "split it between A and B" into equal-percentage legs and normalizes
 * self-recipient aliases to empty strings (the caller substitutes the owner's SnowMoon wallet).
 * Pure and deterministic — the model's job is extraction, this pass guarantees invariants.
 */
export function normalizeAutomationExtraction(ext: AutomationExtraction): AutomationExtraction {
  const out: AutomationExtraction = { ...ext };
  if (typeof out.recipientInput === "string" && isSelfRecipientAlias(out.recipientInput)) out.recipientInput = "";
  // Sender filter hygiene: keep only a plausible 0x address or ENS-shaped name — anything else
  // (prose, the recipient by mistake) must degrade to "no restriction", never silently block deposits.
  if (typeof out.senderFilter === "string") {
    const sf = out.senderFilter.trim();
    out.senderFilter = /^(0x[0-9a-fA-F]{40}|[a-z0-9][a-z0-9-]*(\.[a-z0-9-]+)+)$/i.test(sf) ? sf : null;
  } else out.senderFilter = null;
  if (!Array.isArray(out.splits) || !out.splits.length) return out;
  const legs: NonNullable<AutomationExtraction["splits"]> = [];
  for (const leg of out.splits) {
    if (!leg || typeof leg !== "object") continue;
    const recipient = typeof leg.recipientInput === "string" ? leg.recipientInput.trim() : "";
    // "split it between vitalik.eth and my backup wallet" — one leg carrying two recipients.
    const parts = recipient && /\s+(?:and|&)\s+|,/i.test(recipient)
      ? recipient.split(/\s+(?:and|&)\s+|\s*,\s*/i).map((p) => p.trim()).filter(Boolean)
      : [];
    if (parts.length >= 2 && leg.action !== "RETAIN") {
      const each = Math.floor((leg.percent / parts.length) * 100) / 100;
      let used = 0;
      parts.forEach((part, i) => {
        const percent = i === parts.length - 1 ? Math.round((leg.percent - used) * 100) / 100 : each;
        used += i === parts.length - 1 ? 0 : each;
        legs.push({ ...leg, percent, recipientInput: isSelfRecipientAlias(part) ? "" : part });
      });
      continue;
    }
    legs.push({ ...leg, recipientInput: recipient && isSelfRecipientAlias(recipient) ? "" : recipient });
  }
  out.splits = legs;
  return out;
}

/**
 * Deterministic extraction → armable-plan compiler.
 *
 * The one rule that matters for UX: a bridge with no named recipient is a SELF-BRIDGE —
 * the destination recipient silently defaults to the owner's own SnowMoon wallet and the
 * Pre-Arm card renders immediately. A recipient is only ever *asked for* when the user
 * explicitly wants to send/transfer/pay someone else (DIRECT_TRANSFER) without naming them.
 * Pure and exported for tests.
 */
export interface AutomationPlanShape {
  sourceChain: "base-sepolia" | "unichain-sepolia";
  triggerType: "BALANCE_ABOVE" | "INCOMING_TRANSFER_ABOVE";
  thresholdAmount: string;
  actionType: "BRIDGE_AND_SEND" | "DIRECT_TRANSFER";
  amountMode: "EXCESS_ABOVE_THRESHOLD" | "FIXED_AMOUNT" | "FULL_BALANCE" | "DEPOSIT_AMOUNT";
  fixedAmount?: string;
  recipientInput?: string;
  splits?: { percent: number; action: "RETAIN" | "DIRECT_TRANSFER" | "BRIDGE_AND_SEND"; recipientInput?: string; dst?: "base-sepolia" | "unichain-sepolia" }[];
  mode: "ONE_TIME" | "RECURRING";
  cooldownSeconds: number;
  maxSingleTxCap: string;
  notifyTelegram: boolean;
  notifyEmail: boolean;
  senderFilter?: string;
}

export function automationPlanFromExtraction(
  normalized: AutomationExtraction,
  selfAddress: string,
): { plan: AutomationPlanShape | null; missing: string[] } {
  const extractedSplits = Array.isArray(normalized.splits) ? normalized.splits.filter((leg) => leg && Number(leg.percent) > 0) : undefined;
  const missing = [...new Set(normalized.missing ?? [])];
  // Split legs carry their own per-leg recipients — never ask for a single recipient when splits exist.
  // Bridges never need a recipient either: an omitted one self-bridges to the owner's own wallet,
  // so even a model-reported recipientInput gap is dropped for anything that isn't a direct transfer.
  const actionType = normalized.actionType ?? "BRIDGE_AND_SEND";
  if (extractedSplits?.length || actionType !== "DIRECT_TRANSFER") {
    for (let i = missing.length - 1; i >= 0; i--) if (missing[i] === "recipientInput") missing.splice(i, 1);
  }
  // Recipient is required ONLY for direct transfers (paying someone else same-chain) with no recipient
  // named. Bridges without a recipient self-bridge to the owner's own wallet — never ask.
  if (!normalized.recipientInput && !extractedSplits?.length && actionType === "DIRECT_TRANSFER" && !missing.includes("recipientInput")) {
    missing.push("recipientInput");
  }
  if (!normalized.thresholdAmount && !missing.includes("thresholdAmount")) missing.push("thresholdAmount");
  if (normalized.amountMode === "FIXED_AMOUNT" && !normalized.fixedAmount && !missing.includes("fixedAmount")) missing.push("fixedAmount");
  if (missing.length) return { plan: null, missing };
  return {
    plan: {
      sourceChain: normalized.sourceChain ?? "base-sepolia",
      notifyTelegram: normalized.notifyTelegram !== false,
      notifyEmail: normalized.notifyEmail !== false,
      triggerType: normalized.triggerType ?? "BALANCE_ABOVE",
      thresholdAmount: normalized.thresholdAmount!,
      actionType,
      amountMode: normalized.amountMode ?? "FIXED_AMOUNT",
      fixedAmount: normalized.fixedAmount ?? undefined,
      // Self-bridge default: an omitted recipient on a bridge means the owner's own wallet on the destination chain.
      recipientInput: normalized.recipientInput || selfAddress,
      ...(extractedSplits?.length ? {
        splits: extractedSplits.map((leg) => ({
          percent: Number(leg.percent), action: leg.action,
          ...(leg.action === "RETAIN" ? {} : { recipientInput: leg.recipientInput || selfAddress }),
          ...(leg.dst ? { dst: leg.dst } : {}),
        })),
      } : {}),
      mode: normalized.mode ?? "ONE_TIME",
      cooldownSeconds: 3600,
      maxSingleTxCap: "1",
      ...(normalized.senderFilter ? { senderFilter: normalized.senderFilter } : {}),
    },
    missing: [],
  };
}
