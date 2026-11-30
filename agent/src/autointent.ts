import { generateGeminiText, loadGeminiConfig } from "./gemini.js";

/**
 * Natural-language automation-rule intent: detects "when X happens, do Y automatically"
 * phrasing and extracts structured rule parameters with the fast Gemini model.
 * Pure extraction — never moves funds; rule creation itself goes through ruleEngine validation.
 */

export function looksLikeAutomation(message: string): boolean {
  const m = message.toLowerCase();
  const hasTriggerWord = /\b(when|whenever|every time|each time|once|if)\b/.test(m);
  const hasCondition = /\b(usdc|balance|deposit|arrives?|lands?|receives?|passes|reaches|crosses|hits?|exceeds?|above|over|income|incoming)\b/.test(m);
  const hasAction = /\b(bridge|send|transfer|move|forward|pay)\b/.test(m);
  return hasTriggerWord && hasCondition && hasAction;
}

export interface AutomationExtraction {
  isAutomation: boolean;
  triggerType?: "BALANCE_ABOVE" | "INCOMING_TRANSFER_ABOVE";
  thresholdAmount?: string;
  actionType?: "BRIDGE_AND_SEND" | "DIRECT_TRANSFER";
  amountMode?: "FIXED_AMOUNT" | "EXCESS_ABOVE_THRESHOLD" | "FULL_BALANCE";
  fixedAmount?: string | null;
  recipientInput?: string;
  mode?: "ONE_TIME" | "RECURRING";
  notifyTelegram?: boolean;
  notifyEmail?: boolean;
  missing?: string[];
}

export async function extractAutomationRule(message: string): Promise<AutomationExtraction | null> {
  const config = loadGeminiConfig(process.env);
  config.model = (process.env.GEMINI_FLASH_MODEL || process.env.GEMINI_MODEL || "gemini-2.5-flash").trim();
  if (!config.apiKey) return null;
  const system = "You extract autonomous wallet automation rules from user messages for a USDC wallet on Base Sepolia testnet. Return strict JSON only, never prose.";
  const prompt = `Message: """${message.slice(0, 2000)}"""

Extract into this exact JSON shape:
{
  "isAutomation": boolean,
  "triggerType": "BALANCE_ABOVE" or "INCOMING_TRANSFER_ABOVE",
  "thresholdAmount": decimal string in USDC,
  "actionType": "BRIDGE_AND_SEND" or "DIRECT_TRANSFER",
  "amountMode": "FIXED_AMOUNT" or "EXCESS_ABOVE_THRESHOLD" or "FULL_BALANCE",
  "fixedAmount": decimal string or null,
  "recipientInput": destination 0x address or ENS name exactly as written,
  "mode": "ONE_TIME" or "RECURRING",
  "notifyTelegram": boolean,
  "notifyEmail": boolean,
  "missing": array listing any of ["thresholdAmount","fixedAmount","recipientInput"] genuinely absent from the message
}

Rules:
- isAutomation is true only when the user wants a persistent FUTURE rule that fires automatically when a condition hits, not an immediate one-time transfer.
- BALANCE_ABOVE fires when total wallet balance passes the threshold; INCOMING_TRANSFER_ABOVE fires when a single deposit of at least the threshold arrives. Default BALANCE_ABOVE unless the user clearly describes a single incoming payment.
- BRIDGE_AND_SEND moves funds cross-chain to Unichain Sepolia and delivers to the recipient; DIRECT_TRANSFER sends same-chain on Base Sepolia. Default BRIDGE_AND_SEND when "bridge" is mentioned, DIRECT_TRANSFER for plain same-chain sends.
- If a specific amount to move is stated, use FIXED_AMOUNT with that amount in fixedAmount. "Everything" or "all" means FULL_BALANCE. "The excess" or "whatever is above" means EXCESS_ABOVE_THRESHOLD.
- ONE_TIME unless the user says recurring, ongoing, or every time.
- notifyTelegram / notifyEmail true only if the user asks to be notified on that channel.`;
  try {
    const text = await generateGeminiText(config, [
      { role: "system", content: system },
      { role: "user", content: prompt },
    ], 900, true);
    const parsed = JSON.parse(text.replace(/```json|```/g, "").trim()) as AutomationExtraction;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}
