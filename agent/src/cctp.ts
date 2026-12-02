import { createHash } from "node:crypto";
import {
  erc20Abi, formatUnits, getAddress, isAddress, keccak256, parseEventLogs, parseUnits, recoverAddress,
  slice, hexToNumber, pad, size, type Address, type Hex,
} from "viem";
import {
  CCTP_CHAINS, CCTP_CHAIN_IDS, IRIS_API, MESSAGE_TRANSMITTER_V2, TOKEN_MESSENGER_V2,
  rpcClient, verifyOnRpc, withBackoff, type CctpChainId,
} from "./circle.js";
import { NATIVE_CHAINS, SNOWMOON_REACTIVE_LASNA, nativeConfirm, nativeContractCall, nativePublicClient, nativeTransferGas, nativeTransferUsdc, type NativeChainId } from "./nativeexec.js";
import { getUserNativeWallet, nativeSigningAccountForAddress, ownerForNativeWallet, walletCryptoConfigured } from "./nativewallet.js";
import type { PrivateKeyAccount } from "viem/accounts";
import { kvGet, kvSet } from "./db.js";
import { escrowAbi } from "./chainClient.js";
import { autoRevivePrimaryIfNeeded } from "./autorevive.js";
import { generateGeminiText, loadGeminiConfig } from "./gemini.js";

export const CCTP_SPEC_TAG = "[snowmoon:cctp]";
export const FAST_FINALITY = 1000;
const MAX_USDC = Number(process.env.CCTP_MAX_USDC || 500);
const MIN_ETH_GAS = parseUnits(process.env.CCTP_MIN_ETH_GAS || "0.00005", 18);
const BURN_ADDRESSES = new Set([
  "0x0000000000000000000000000000000000000000", "0x000000000000000000000000000000000000dead",
  "0xdead000000000000000000000000000000000000", "0x0000000000000000000000000000000000000001",
  "0xffffffffffffffffffffffffffffffffffffffff",
]);
const DENYLIST = new Set((process.env.CCTP_DENYLIST || "").split(/[\s,]+/).filter(Boolean).map((a) => a.toLowerCase()));

export type TransferMode = "DIRECT_TRANSFER" | "CROSS_CHAIN_BRIDGE";
export type AssetId = "USDC" | "ETH" | "LREACT";
export type ChainId = CctpChainId | "reactive-lasna";
export type SplitLegAction = "RETAIN" | "DIRECT_TRANSFER" | "BRIDGE_AND_SEND";
export interface CctpSplitLeg {
  percent: number;
  action: SplitLegAction;
  recipient?: Address;
  ensName?: string;
  dst?: ChainId;
}
export interface CctpSpec { mode: TransferMode; src: ChainId; dst: ChainId; amount: string; recipient: Address; asset?: AssetId; splitLegs?: CctpSplitLeg[] }
export type CctpFields = { mode?: TransferMode; src?: string; dst?: string; amount?: string; recipient?: string; asset?: string };

export function chainLabel(id: ChainId): string {
  return id === "reactive-lasna" ? NATIVE_CHAINS["reactive-lasna"].label : CCTP_CHAINS[id].label;
}

export function encodeCctpSpec(s: CctpSpec): string {
  const asset = s.asset ?? "USDC";
  const instruction = s.splitLegs?.length
    ? `Split ${s.amount} ${asset} on ${chainLabel(s.src)} across ${s.splitLegs.length} treasury legs: ${s.splitLegs.map((leg) => `${leg.percent}% ${leg.action === "RETAIN" ? "retained" : leg.action === "DIRECT_TRANSFER" ? "sent" : "bridged"}${leg.recipient ? ` to ${leg.ensName ?? leg.recipient}` : ""}`).join("; ")}`
    : s.mode === "DIRECT_TRANSFER"
      ? `Send ${s.amount} ${asset} on ${chainLabel(s.src)} to ${s.recipient}`
      : `Bridge ${s.amount} ${asset} ${chainLabel(s.src)} -> ${chainLabel(s.dst)} via CCTP V2, then send ${s.amount} ${asset} to ${s.recipient}`;
  return `${CCTP_SPEC_TAG} ${JSON.stringify({ v: 1, ...s })}\n${instruction}`;
}

function parseSplitLegs(value: unknown, src: ChainId): CctpSplitLeg[] | null {
  if (!Array.isArray(value) || !value.length || value.length > 8) return null;
  const legs: CctpSplitLeg[] = [];
  let total = 0;
  for (const raw of value) {
    if (!raw || typeof raw !== "object") return null;
    const j = raw as Record<string, unknown>;
    const percent = typeof j.percent === "number" ? j.percent : typeof j.percent === "string" ? Number(j.percent) : NaN;
    const action = j.action === "RETAIN" || j.action === "DIRECT_TRANSFER" || j.action === "BRIDGE_AND_SEND" ? j.action : null;
    if (!action || !Number.isFinite(percent) || percent <= 0 || percent > 100) return null;
    total += percent;
    const recipientRaw = typeof j.recipient === "string" ? j.recipient : "";
    if (action !== "RETAIN" && !isAddress(recipientRaw)) return null;
    const dstRaw = typeof j.dst === "string" ? j.dst : action === "BRIDGE_AND_SEND" ? (src === "base-sepolia" ? "unichain-sepolia" : "base-sepolia") : src;
    const dstOk = dstRaw === "reactive-lasna" || !!CCTP_CHAINS[dstRaw as CctpChainId];
    if (!dstOk) return null;
    legs.push({
      percent,
      action,
      ...(recipientRaw ? { recipient: getAddress(recipientRaw) } : {}),
      ...(typeof j.ensName === "string" && j.ensName ? { ensName: j.ensName } : {}),
      dst: dstRaw as ChainId,
    });
  }
  return Math.abs(total - 100) <= 0.001 ? legs : null;
}

export function parseCctpSpec(raw: string): CctpSpec | null {
  if (!raw.startsWith(CCTP_SPEC_TAG)) return null;
  const m = /^\[snowmoon:cctp\]\s*(\{[^\n]*\})/.exec(raw);
  if (!m) return null;
  try {
    const j = JSON.parse(m[1]!) as Partial<CctpSpec>;
    const chainOk = (c: string) => c === "reactive-lasna" || !!CCTP_CHAINS[c as CctpChainId];
    if (!j.src || !j.dst || !chainOk(j.src) || !chainOk(j.dst) || !j.amount || !j.recipient || !isAddress(j.recipient)) return null;
    const mode = j.mode === "DIRECT_TRANSFER" || j.mode === "CROSS_CHAIN_BRIDGE"
      ? j.mode
      : j.src === j.dst ? "DIRECT_TRANSFER" : "CROSS_CHAIN_BRIDGE";
    const asset = j.asset === "ETH" ? "ETH" as const : j.asset === "LREACT" ? "LREACT" as const : undefined;
    const splitLegs = j.splitLegs === undefined ? undefined : parseSplitLegs(j.splitLegs, j.src);
    if (j.splitLegs !== undefined && !splitLegs) return null;
    return { mode, src: j.src, dst: j.dst, amount: j.amount, recipient: getAddress(j.recipient), ...(asset ? { asset } : {}), ...(splitLegs ? { splitLegs } : {}) };
  } catch { return null; }
}

// ---------- intent ----------
const CHAIN_WORDS: { re: RegExp; id: ChainId | "unsupported" }[] = [
  { re: /\bbase(?:[\s-]*sepolia)?\b/gi, id: "base-sepolia" },
  { re: /\buni(?:chain)?(?:[\s-]*sepolia)?\b/gi, id: "unichain-sepolia" },
  { re: /\b(?:reactive(?:[\s-]*(?:lasna|network|chain))?|lasna)\b/gi, id: "reactive-lasna" },
  { re: /\b(?:arc(?:[\s-]*(?:testnet|chain|network))?|ethereum|eth\s+sepolia|sepolia\s+eth|arbitrum|optimism|op\s+sepolia|polygon|avalanche|avax|solana|linea|sonic|world\s*chain|sei|hyperevm|ink|plume|codex|monad)\b/gi, id: "unsupported" },
];

export function resolveChain(word: string | undefined): ChainId | "unsupported" | undefined {
  if (!word?.trim()) return undefined;
  if (word === "reactive-lasna") return "reactive-lasna";
  if ((CCTP_CHAIN_IDS as string[]).includes(word)) return word as CctpChainId;
  for (const c of CHAIN_WORDS) { c.re.lastIndex = 0; if (c.re.test(word)) return c.id; }
  return "unsupported";
}

export function looksCrossChain(message: string): boolean {
  if (/github\.com\//i.test(message)) return false;
  const usdc = /\busdc\b/i.test(message);
  const verb = /\b(bridge|cctp|cross[\s-]?chain|send|transfer|move|pay|payout)\b/i.test(message);
  const directVerb = /\b(send|transfer|pay)\b/i.test(message);
  const chains = CHAIN_WORDS.filter((c) => c.id !== "unsupported").filter((c) => { c.re.lastIndex = 0; return c.re.test(message); }).length;
  return (/\b(bridge|cctp|cross[\s-]?chain)\b/i.test(message) && (usdc || chains > 0)) || (usdc && verb && chains >= 1) || (usdc && directVerb);
}

interface Parsed { fields: CctpFields; ambiguous: string[]; mode: TransferMode }

function deterministicParse(message: string): Pick<Parsed, "fields" | "ambiguous"> {
  const fields: CctpFields = {};
  const ambiguous: string[] = [];
  const hits: { at: number; id: ChainId | "unsupported"; word: string }[] = [];
  for (const c of CHAIN_WORDS) {
    c.re.lastIndex = 0;
    for (const m of message.matchAll(c.re)) hits.push({ at: m.index ?? 0, id: c.id, word: m[0] });
  }
  hits.sort((a, b) => a.at - b.at);
  for (const h of hits) {
    const before = message.slice(Math.max(0, h.at - 14), h.at).toLowerCase();
    if (/\b(to|into|onto|towards|on\s+to)\s+(the\s+)?$/.test(before) && !fields.dst) fields.dst = h.id === "unsupported" ? h.word : h.id;
    else if (/\b(from|on|in|have|hold)\s+(the\s+|my\s+)?$/.test(before) && !fields.src) fields.src = h.id === "unsupported" ? h.word : h.id;
  }
  const unique = [...new Set(hits.map((h) => (h.id === "unsupported" ? h.word : h.id)))];
  if (!fields.src && unique[0] && unique[0] !== fields.dst) fields.src = unique[0];
  if (!fields.dst && unique.find((u) => u !== fields.src)) fields.dst = unique.find((u) => u !== fields.src);
  const amounts = [...message.matchAll(/(?:\$\s*)?(\d+(?:\.\d+)?)\s*(?:usdc|\$|dollars?|eth|l?react)\b|\$\s*(\d+(?:\.\d+)?)/gi)].map((m) => m[1] ?? m[2]!);
  if (!amounts.length && /\b(eth|ether)\b/i.test(message)) {
    const ethM = /(\d+(?:\.\d+)?)\s*(?:eth|ether)\b/i.exec(message);
    if (ethM) amounts.push(ethM[1]!);
  }
  if (!amounts.length && /\b(l?react)\b/i.test(message)) {
    const rm = /(\d+(?:\.\d+)?)\s*(?:l?react)\b/i.exec(message);
    if (rm) amounts.push(rm[1]!);
  }
  if (/\b(eth|ether)\b/i.test(message) && !/\busdc\b/i.test(message)) fields.asset = "ETH";
  if (/\b(l?react)\b/i.test(message) && !/\busdc\b/i.test(message)) fields.asset = "LREACT";
  // "top up SnowMoonReactive with N react" resolves the contract recipient automatically.
  if (/\btop\s*up\s+snowmoonreactive\b/i.test(message) || /\bsnowmoonreactive\b/i.test(message)) fields.recipient = SNOWMOON_REACTIVE_LASNA;
  const distinct = [...new Set(amounts.map((a) => String(Number(a))))];
  if (distinct.length === 1) fields.amount = distinct[0];
  else if (distinct.length > 1) ambiguous.push(`amount (${distinct.join(" vs ")} USDC)`);
  const full = [...new Set([...message.matchAll(/\b0x[0-9a-fA-F]{40}\b/g)].map((m) => m[0]))];
  if (full.length === 1) fields.recipient = full[0];
  else if (full.length > 1) ambiguous.push("recipient (more than one address)");
  else if (/\b(?:to\s+)?(?:my\s+(?:own\s+)?(?:circle\s+)?(?:agent\s+)?wallet|myself|me)\b/i.test(message) && /\b(?:send|transfer|bridge|move|pay)\b/i.test(message)) fields.recipient = "self";
  else if (/\b0x(?:[0-9a-fA-F]{1,39}\b|[0-9a-fA-F]*(?:\.{2,}|…)[0-9a-fA-F]*)/.test(message)) ambiguous.push("recipient (shortened address — paste the full 42-character 0x address)");
  return { fields, ambiguous };
}

async function llmParse(message: string): Promise<CctpFields | null> {
  const cfg = loadGeminiConfig(process.env);
  if (!cfg.apiKey) return null;
  try {
    const text = await generateGeminiText(cfg, [
      { role: "system", content: 'Extract a USDC send or bridge request. Supported chains: "base-sepolia", "unichain-sepolia". Reply JSON only: {"mode":"DIRECT_TRANSFER"|"CROSS_CHAIN_BRIDGE"|null,"src":string|null,"dst":string|null,"amount":string|null,"recipient":string|null}. A direct send may use the one explicitly named chain for both src and dst. A bridge requires both source and destination to be explicitly named; never guess a missing chain. Never invent addresses or amounts. If the user names another chain, return its name as written.' },
      { role: "user", content: message.slice(0, 4000) },
    ], 300, true, AbortSignal.timeout(8_000));
    const j = JSON.parse(text.replace(/^```json\s*|```$/g, "")) as Record<string, unknown>;
    const out: CctpFields = {};
    for (const k of ["src", "dst", "amount", "recipient"] as const) if (typeof j[k] === "string" && (j[k] as string).trim()) out[k] = (j[k] as string).trim();
    return out;
  } catch { return null; }
}

// ---------- Gemini financial planner with live wallet context ----------
export interface WalletContext {
  wallet: string | null;
  network: string;
  balances: Record<string, { usdc: string; eth: string }>;
  lreact?: string;
}
export interface FinancialIntent {
  kind: "bridge" | "transfer" | "query" | "unrelated";
  src?: string; dst?: string;
  asset?: "USDC" | "ETH" | "LREACT";
  amountMode?: "exact" | "all" | "half" | "percent" | "rest_after_leave";
  amount?: string; percent?: number; leave?: string;
  recipient?: string;
  query?: "balances" | "gas" | "chains" | "other";
  reply?: string;
}

/** Gemini (gemini-2.5-flash via NEAR AI Cloud) reasons over the user's message with their live
 *  Circle wallet balances injected, returning structured intent semantics. Deterministic code —
 *  never the LLM — computes the final amounts from the live balances. */
export async function geminiFinancialIntent(message: string, ctx: WalletContext): Promise<FinancialIntent | null> {
  const apiKey = (process.env.NEAR_AI_API_KEY ?? "").trim();
  const baseUrl = (process.env.NEAR_AI_BASE_URL ?? "https://cloud-api.near.ai/v1").trim();
  if (!apiKey) return null;
  const model = process.env.NEAR_AI_FAST_MODEL || "google/gemini-2.5-flash";
  const bal = `${Object.entries(ctx.balances).map(([id, b]) => `${id}: ${b.usdc} USDC, ${b.eth} ETH`).join("; ")}${ctx.lreact !== undefined ? `; Reactive Lasna: ${ctx.lreact} lREACT` : ""}`;
  const system = [
    "You are the financial intent planner for SnowMoon Omni, a multi-asset transfer/bridge agent (USDC, ETH, lREACT). Classify the user's message and extract intent as JSON only.",
    `Live context: network=${ctx.network}; supported chains: base-sepolia (Base Sepolia), unichain-sepolia (Unichain Sepolia), reactive-lasna (Reactive Lasna, chainId 5318007); user's SnowMoon Wallet: ${ctx.wallet ?? "not set up yet"}; live balances: ${bal || "unknown"}.`,
    'Reply JSON only: {"kind":"bridge"|"transfer"|"query"|"unrelated","src":chain|null,"dst":chain|null,"amountMode":"exact"|"all"|"half"|"percent"|"rest_after_leave"|null,"amount":string|null,"percent":number|null,"leave":string|null,"recipient":"0x...or self"|null,"query":"balances"|"gas"|"chains"|"other"|null,"reply":string|null}.',
    "Rules: kind=bridge for cross-chain moves (bridge/move/cctp between two chains, or 'move X to <chain>' implying a relocation), kind=transfer for same-chain sends. Include asset: \"USDC\", \"ETH\" or \"LREACT\" — LREACT when the user says react/lreact, ETH when eth/ether, otherwise USDC. Only USDC can be bridged cross-chain (CCTP): ETH and LREACT are same-chain direct transfers only. lREACT lives on reactive-lasna. If the user tries to bridge ETH/LREACT, still return kind=bridge so the UI can explain, but note it in reply.",
    'amountMode: "all" for all/max/everything; "half" for half; "percent" with percent for percentage requests; "rest_after_leave" with leave for "leave N and move the rest"; "exact" with amount for explicit amounts; null when no amount mentioned.',
    "Write every user-facing reply in crisp, concise professional English, never mirroring the user's language or slang. " +
    'query: use for non-financial questions about the user\'s balances, gas, or supported chains — and write a crisp 1-2 sentence answer in reply using the live balance numbers exactly as given.',
    'recipient: a full 0x address only if literally present, or "self" when the user says my wallet/myself/me; otherwise null. Never invent addresses or chain names. Chains must be exactly base-sepolia, unichain-sepolia or reactive-lasna.',
    'Examples: "send 2 react to 0xabc" -> {"kind":"transfer","src":"reactive-lasna","asset":"LREACT","amountMode":"exact","amount":"2","recipient":"0xabc"}. "top up SnowMoonReactive with 5 react" -> {"kind":"transfer","src":"reactive-lasna","asset":"LREACT","amountMode":"exact","amount":"5","recipient":null}. "bridge all usdc from base to unichain" -> {"kind":"bridge","src":"base-sepolia","dst":"unichain-sepolia","amountMode":"all","recipient":null}. "leave 5 usdc on base and bridge the rest to unichain" -> {"kind":"bridge","src":"base-sepolia","dst":"unichain-sepolia","amountMode":"rest_after_leave","leave":"5"}. "bridge half my usdc to unichain" -> {"kind":"bridge","dst":"unichain-sepolia","amountMode":"half"}. "send 25% of my base usdc to 0xabc" -> {"kind":"transfer","src":"base-sepolia","amountMode":"percent","percent":25}. "move everything to unichain" -> {"kind":"bridge","dst":"unichain-sepolia","amountMode":"all"}. In query replies write chain names as "Base Sepolia" and "Unichain Sepolia", never the raw ids, and round balances to at most 4 decimals.',
  ].join("\n");
  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model, temperature: 0, max_tokens: 500, response_format: { type: "json_object" },
        messages: [{ role: "system", content: system }, { role: "user", content: message.slice(0, 4000) }],
      }),
      signal: AbortSignal.timeout(9_000),
    });
    if (!res.ok) return null;
    const json = await res.json() as { choices?: { message?: { content?: string } }[] };
    const content = json.choices?.[0]?.message?.content;
    if (!content) return null;
    const j = JSON.parse(content.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/^```json\s*|```$/g, "").trim()) as Record<string, unknown>;
    const kind = j.kind === "bridge" || j.kind === "transfer" || j.kind === "query" ? j.kind : "unrelated";
    const out: FinancialIntent = { kind };
    if (j.asset === "ETH" || j.asset === "USDC" || j.asset === "LREACT") out.asset = j.asset;
  if (typeof j.src === "string") out.src = j.src;
    if (typeof j.dst === "string") out.dst = j.dst;
    if (j.amountMode === "exact" || j.amountMode === "all" || j.amountMode === "half" || j.amountMode === "percent" || j.amountMode === "rest_after_leave") out.amountMode = j.amountMode;
    if (typeof j.amount === "string" && /^\d+(\.\d+)?$/.test(j.amount)) out.amount = j.amount;
    if (typeof j.percent === "number" && j.percent > 0 && j.percent <= 100) out.percent = j.percent;
    if (typeof j.leave === "string" && /^\d+(\.\d+)?$/.test(j.leave)) out.leave = j.leave;
    if (typeof j.recipient === "string" && (isAddress(j.recipient, { strict: false }) || j.recipient === "self")) out.recipient = j.recipient;
    if (j.query === "balances" || j.query === "gas" || j.query === "chains" || j.query === "other") out.query = j.query;
    if (typeof j.reply === "string" && j.reply.trim()) out.reply = j.reply.trim().slice(0, 600);
    return out;
  } catch { return null; }
}

const floor6 = (n: number) => Math.floor(n * 1e6) / 1e6;

/** Deterministic amount math from live balances — Gemini never computes the final number itself. */
const ETH_GAS_RESERVE = 0.0005; // native ETH kept back for gas on max/half/percent sends
const LREACT_GAS_RESERVE = 0.01; // native lREACT kept back for gas on Reactive Lasna
export function resolveSemanticAmount(intent: FinancialIntent, srcUsdcBalance: number, srcEthBalance = 0): { amount?: string; note?: string; error?: string } {
  if (intent.asset === "LREACT") {
    const bal = srcEthBalance; // caller passes the lasna native balance in this slot
    const fmt = (n: number) => String(Math.floor(n * 1e8) / 1e8);
    switch (intent.amountMode) {
      case "all": {
        const n = Math.floor((bal - LREACT_GAS_RESERVE) * 1e8) / 1e8;
        if (n <= 0) return { error: `Your lREACT balance on Reactive Lasna is ${bal} — after reserving ${LREACT_GAS_RESERVE} lREACT for gas there is nothing left to send.` };
        return { amount: fmt(n), note: `Auto-calculated max sendable lREACT (full balance minus ${LREACT_GAS_RESERVE} lREACT gas reserve).` };
      }
      case "half": {
        const n = Math.floor((bal / 2) * 1e8) / 1e8;
        if (n <= 0) return { error: `Half of your lREACT balance (${bal}) rounds to zero.` };
        return { amount: fmt(n), note: `Half of your live lREACT balance (${bal} lREACT).` };
      }
      case "percent": {
        const p = intent.percent ?? 0;
        const n = Math.floor(((bal * p) / 100) * 1e8) / 1e8;
        if (n <= 0) return { error: `${p}% of your lREACT balance (${bal}) rounds to zero.` };
        return { amount: fmt(n), note: `${p}% of your live lREACT balance (${bal} lREACT).` };
      }
      case "rest_after_leave": {
        const leave = Number(intent.leave ?? "0");
        const n = Math.floor((bal - leave - LREACT_GAS_RESERVE) * 1e8) / 1e8;
        if (n <= 0) return { error: `Leaving ${leave} lREACT plus the gas reserve exceeds your balance of ${bal} lREACT.` };
        return { amount: fmt(n), note: `Auto-calculated: balance ${bal} − leave ${leave} − ${LREACT_GAS_RESERVE} lREACT gas reserve.` };
      }
      default:
        return intent.amount ? { amount: intent.amount } : {};
    }
  }
  if (intent.asset === "ETH") {
    const bal = srcEthBalance;
    const fmt = (n: number) => String(Math.floor(n * 1e8) / 1e8);
    const max = () => Math.floor((bal - ETH_GAS_RESERVE) * 1e8) / 1e8;
    switch (intent.amountMode) {
      case "all": {
        const n = max();
        if (n <= 0) return { error: `Your ETH balance on the source chain is ${bal} — after reserving ${ETH_GAS_RESERVE} ETH for gas there is nothing left to send.` };
        return { amount: fmt(n), note: `Auto-calculated max sendable ETH (full balance minus ${ETH_GAS_RESERVE} ETH gas reserve).` };
      }
      case "half": {
        const n = Math.floor((bal / 2) * 1e8) / 1e8;
        if (n <= 0) return { error: `Half of your ETH balance (${bal}) rounds to zero.` };
        return { amount: fmt(n), note: `Half of your live ETH balance (${bal} ETH).` };
      }
      case "percent": {
        const p = intent.percent ?? 0;
        const n = Math.floor(((bal * p) / 100) * 1e8) / 1e8;
        if (n <= 0) return { error: `${p}% of your ETH balance (${bal}) rounds to zero.` };
        return { amount: fmt(n), note: `${p}% of your live ETH balance (${bal} ETH).` };
      }
      case "rest_after_leave": {
        const leave = Number(intent.leave ?? "0");
        const n = Math.floor((bal - leave - ETH_GAS_RESERVE) * 1e8) / 1e8;
        if (n <= 0) return { error: `Leaving ${leave} ETH plus the gas reserve exceeds your balance of ${bal} ETH.` };
        return { amount: fmt(n), note: `Auto-calculated: balance ${bal} − leave ${leave} − ${ETH_GAS_RESERVE} ETH gas reserve.` };
      }
      default:
        return intent.amount ? { amount: intent.amount } : {};
    }
  }
  const bal = srcUsdcBalance;
  const fmt = (n: number) => String(floor6(n));
  switch (intent.amountMode) {
    case "all": {
      // Reserve the 0.01 USDC watchdog fee; bridges also need headroom for the CCTP fast-transfer
      // fee (~1.3bps of the burned amount), direct transfers do not.
      const bridging = intent.kind === "bridge";
      const n = bridging ? floor6((bal - 0.01) / 1.001) : floor6(bal - 0.01);
      if (n <= 0) return { error: `Your source balance is ${bal} USDC — after reserving the 0.01 USDC Reactive watchdog fee there is nothing left to move.` };
      return { amount: fmt(n), note: bridging ? `Auto-calculated max bridgeable amount (full balance minus the 0.01 USDC Reactive watchdog fee and the small CCTP transfer fee).` : `Auto-calculated max sendable amount (full balance minus the 0.01 USDC Reactive watchdog fee).` };
    }
    case "half": {
      const n = floor6(bal / 2);
      if (n <= 0) return { error: `Your source balance is ${bal} USDC — half of it rounds to zero.` };
      return { amount: fmt(n), note: `Half of your live source balance (${bal} USDC).` };
    }
    case "percent": {
      const p = intent.percent ?? 0;
      const n = floor6((bal * p) / 100);
      if (n <= 0) return { error: `${p}% of your live balance (${bal} USDC) rounds to zero.` };
      return { amount: fmt(n), note: `${p}% of your live source balance (${bal} USDC).` };
    }
    case "rest_after_leave": {
      const leave = Number(intent.leave ?? "0");
      const n = floor6((bal - leave - 0.01) / 1.001);
      if (n <= 0) return { error: `Leaving ${leave} USDC plus the 0.01 USDC watchdog fee exceeds your live balance of ${bal} USDC.` };
      return { amount: fmt(n), note: `Auto-calculated: balance ${bal} − leave ${leave} − 0.01 USDC watchdog fee.` };
    }
    default:
      return intent.amount ? { amount: intent.amount } : {};
  }
}

function deterministicIntentComplete(message: string, fields: CctpFields): boolean {
  const chains = [...new Set(CHAIN_WORDS.filter((c) => c.id !== "unsupported").filter((c) => { c.re.lastIndex = 0; return c.re.test(message); }).map((c) => c.id))];
  if (!fields.amount || !fields.recipient || !fields.src) return false;
  return /\b(bridge|cctp|cross[\s-]?chain)\b/i.test(message)
    ? chains.length >= 2 && !!fields.dst
    : /\b(send|transfer|pay)\b/i.test(message) && chains.length >= 1;
}

/** Gemini reads the sentence; only values that literally appear in it (or resolve to a named chain) survive. */
export async function parseCctpIntent(message: string, overrides: CctpFields = {}, walletCtx?: WalletContext | null, finPrefetched?: FinancialIntent | null): Promise<Parsed & { router: string; fin?: FinancialIntent | null; amountNote?: string; amountError?: string }> {
  const det = deterministicParse(message);
  // Gemini reasons over every prompt with the live wallet context when it is available.
  const fin = finPrefetched !== undefined ? finPrefetched : walletCtx ? await geminiFinancialIntent(message, walletCtx) : null;
  const llm = deterministicIntentComplete(message, det.fields) ? null : await llmParse(message);
  const fields: CctpFields = { ...det.fields };
  let router = "deterministic";
  if (llm) {
    router = `gemini ${loadGeminiConfig(process.env).model}`;
    const lower = message.toLowerCase();
    if (llm.amount && lower.includes(String(Number(llm.amount))) && !fields.amount && !det.ambiguous.some((a) => a.startsWith("amount"))) fields.amount = String(Number(llm.amount));
    if (llm.recipient && isAddress(llm.recipient, { strict: false }) && lower.includes(llm.recipient.toLowerCase()) && !fields.recipient) fields.recipient = llm.recipient;
    const ls = resolveChain(llm.src), ld = resolveChain(llm.dst);
    const mentioned = (value: string | undefined, resolved: ChainId | "unsupported" | undefined) => {
      if (!value || !resolved) return false;
      if (resolved === "unsupported") return lower.includes(value.toLowerCase());
      const rule = CHAIN_WORDS.find((c) => c.id === resolved);
      if (!rule) return false;
      rule.re.lastIndex = 0;
      return rule.re.test(message);
    };
    if (!fields.src && ls && mentioned(llm.src, ls)) fields.src = ls === "unsupported" ? llm.src : ls;
    if (!fields.dst && ld && mentioned(llm.dst, ld)) fields.dst = ld === "unsupported" ? llm.dst : ld;
  }
  let amountNote: string | undefined;
  let amountError: string | undefined;
  if (fin?.asset && !fields.asset) fields.asset = fin.asset;
  if (fin && (fin.kind === "bridge" || fin.kind === "transfer")) {
    const fsrc = resolveChain(fin.src), fdst = resolveChain(fin.dst);
    if (!fields.src && fsrc) fields.src = fsrc === "unsupported" ? fin.src : fsrc;
    if (!fields.dst && fdst) fields.dst = fdst === "unsupported" ? fin.dst : fdst;
    if (!fields.recipient && fin.recipient) fields.recipient = fin.recipient;
    if (fin.amountMode && fin.amountMode !== "exact") {
      const srcId = resolveChain(fields.src);
      const bal = srcId && srcId !== "unsupported" && srcId !== "reactive-lasna" && walletCtx ? Number(walletCtx.balances[srcId]?.usdc ?? "0") : 0;
      const ethBal = srcId === "reactive-lasna"
        ? Number(walletCtx?.lreact ?? "0")
        : srcId && srcId !== "unsupported" && walletCtx ? Number(walletCtx.balances[srcId]?.eth ?? "0") : 0;
      const r = resolveSemanticAmount(fin, bal, ethBal);
      if (r.amount) { fields.amount = r.amount; amountNote = r.note; }
      else if (r.error) amountError = r.error;
    } else if (!fields.amount && fin.amountMode === "exact" && fin.amount) {
      fields.amount = fin.amount;
    }
  }
  for (const k of ["src", "dst", "amount", "recipient"] as const) if (overrides[k]?.trim()) fields[k] = overrides[k]!.trim();
  if (overrides.mode === "DIRECT_TRANSFER" || overrides.mode === "CROSS_CHAIN_BRIDGE") fields.mode = overrides.mode;
  const ambiguous = det.ambiguous.filter((a) => !(a.startsWith("amount") && overrides.amount) && !(a.startsWith("recipient") && overrides.recipient));
  const bridgeWords = /\b(bridge|cctp|cross[\s-]?chain)\b/i.test(message);
  // "move N usdc to <chain>" relocates funds across chains: default the unnamed source to the other supported chain.
  if (/\b(move|bridge)\b/i.test(message) && fields.dst && !fields.src) {
    const dr = resolveChain(fields.dst);
    if (dr && dr !== "unsupported") {
      fields.src = dr === "base-sepolia" ? "unichain-sepolia" : "base-sepolia";
      if (!fields.mode) fields.mode = "CROSS_CHAIN_BRIDGE";
    }
  }
  const src = resolveChain(fields.src), dst = resolveChain(fields.dst);
  const directVerb = /\b(send|transfer|pay)\b/i.test(message);
  const mode = fields.mode ?? (bridgeWords || (src && dst && src !== dst) ? "CROSS_CHAIN_BRIDGE" : "DIRECT_TRANSFER");
  const mentionedChains = [...new Set(CHAIN_WORDS.filter((c) => c.id !== "unsupported")
    .filter((c) => { c.re.lastIndex = 0; return c.re.test(message); }).map((c) => c.id))];
  if (mode === "CROSS_CHAIN_BRIDGE" && mentionedChains.length < 2 && !overrides.src && !overrides.dst) {
    if (fields.dst && !fields.src) fields.dst = undefined;
    if ((!fields.src || !fields.dst) && !ambiguous.some((a) => a.startsWith("destination chain") || a.startsWith("source chain"))) {
      ambiguous.push("destination chain (a bridge request must name both chains)");
    }
  }
  if (mode === "DIRECT_TRANSFER" && src && src !== "unsupported" && (!fields.dst || dst === "unsupported")) fields.dst = src;
  if (mode === "CROSS_CHAIN_BRIDGE" && fields.src && !fields.dst && bridgeWords
    && !ambiguous.some((a) => a.startsWith("destination chain"))) {
    ambiguous.push("destination chain (a bridge request must name both chains)");
  }
  if (mode === "CROSS_CHAIN_BRIDGE" && src && dst && src === dst && !ambiguous.some((a) => a.startsWith("source and destination"))) {
    ambiguous.push("source and destination chains must differ for a bridge");
  }
  if (directVerb && !bridgeWords && src && src !== "unsupported" && !fields.dst) fields.dst = src;
  fields.mode = mode;
  // Native ETH/lREACT cannot be bridged (CCTP is USDC-only) — force same-chain direct transfer.
  if ((fields.asset === "ETH" || fields.asset === "LREACT") && mode === "CROSS_CHAIN_BRIDGE") {
    fields.mode = "DIRECT_TRANSFER";
    if (src && src !== "unsupported") fields.dst = fields.src;
  }
  if (fields.asset === "ETH" || fields.asset === "LREACT") {
    // strip the bridge-only ambiguity errors — they do not apply to native transfers
    for (let i = ambiguous.length - 1; i >= 0; i--) if (ambiguous[i]!.includes("bridge request")) ambiguous.splice(i, 1);
  }
  // lREACT lives only on Reactive Lasna — pin both ends there.
  if (fields.asset === "LREACT") {
    fields.src = "reactive-lasna";
    fields.dst = "reactive-lasna";
    fields.mode = "DIRECT_TRANSFER";
  }
  if (fin?.kind === "bridge" || fin?.kind === "transfer") router = `gemini ${process.env.NEAR_AI_FAST_MODEL || "google/gemini-2.5-flash"}`;
  return { fields, ambiguous, mode, router, fin, ...(amountNote ? { amountNote } : {}), ...(amountError ? { amountError } : {}) };
}

// ---------- pre-flight ----------
export type CheckStatus = "pass" | "fail" | "warn" | "skip";
export interface PreflightCheck { id: string; label: string; status: CheckStatus; detail: string }
export interface Quote { feeBps: number; maxFee: string; burnAmount: string; finality: number; amountRaw: string; maxFeeRaw: string; burnRaw: string; note?: string }
export interface Preflight {
  ok: boolean; missing: string[]; ambiguous: string[]; fields: CctpFields; spec: CctpSpec | null;
  checks: PreflightCheck[]; quote: Quote | null; wallet: Address | null; needsWalletSetup: boolean;
  faucetUrl: string; checkedAt: string; isSelfBridge?: boolean; amountNote?: string;
}
const WATCHDOG_FEE_RAW = 10_000n;
const WATCHDOG_FEE = "0.01";
const CIRCLE_FAUCET_URL = "https://faucet.circle.com";

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

const STANDARD_FINALITY = 2000;

async function fetchFeeRows(src: CctpChainId, dst: CctpChainId): Promise<{ finalityThreshold: number; minimumFee: number }[]> {
  const r = await fetch(`${IRIS_API}/v2/burn/USDC/fees/${CCTP_CHAINS[src].domain}/${CCTP_CHAINS[dst].domain}`, { signal: AbortSignal.timeout(8_000) });
  if (!r.ok) throw new Error(`Iris fee API ${r.status}`);
  const rows = (await r.json()) as { finalityThreshold: number; minimumFee: number }[];
  if (!Array.isArray(rows) || !rows.length) throw new Error("Iris fee API returned no rows");
  return rows;
}

export async function feeQuote(src: CctpChainId, dst: CctpChainId, amountRaw: bigint): Promise<Quote> {
  let rows: { finalityThreshold: number; minimumFee: number }[] | null = null;
  let note: string | undefined;
  try {
    rows = await fetchFeeRows(src, dst);
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 400));
    rows = await fetchFeeRows(src, dst).catch(() => null);
  }
  let fast: { finalityThreshold: number; minimumFee: number } | undefined;
  if (!rows) {
    // Iris fee endpoint unreachable: fall back to standard CCTP finality, which carries zero fast-transfer fee.
    fast = { finalityThreshold: STANDARD_FINALITY, minimumFee: 0 };
    note = "Iris fast-fee quote unreachable; using standard finality (no fast-transfer fee).";
  } else {
    fast = rows.find((x) => x.finalityThreshold === FAST_FINALITY) ?? rows.find((x) => x.finalityThreshold === STANDARD_FINALITY) ?? rows[0];
  }
  const bps = Number(fast?.minimumFee ?? 0);
  // Fee is charged on the burned amount; burn amount + headroom so the recipient still receives the exact amount.
  const milli = BigInt(Math.ceil(bps * 1000));
  const maxFee = milli === 0n ? 0n : (amountRaw * milli * 12n) / (10_000_000n * 10n) + 1n;
  const burn = amountRaw + maxFee;
  return { feeBps: bps, finality: fast?.finalityThreshold ?? FAST_FINALITY, amountRaw: amountRaw.toString(), maxFeeRaw: maxFee.toString(), burnRaw: burn.toString(), maxFee: formatUnits(maxFee, 6), burnAmount: formatUnits(burn, 6), ...(note ? { note } : {}) };
}

const KNOWN_CONTRACTS = (id: CctpChainId) => new Set([CCTP_CHAINS[id].usdc.toLowerCase(), TOKEN_MESSENGER_V2.toLowerCase(), MESSAGE_TRANSMITTER_V2.toLowerCase()]);

/** Live on-chain quarantine/strike status for both worker agents — shared by preflight and MCP health. */
export async function workerAgentStatus(): Promise<{ primary: { address: Address; quarantined: boolean }; backup: { address: Address; quarantined: boolean }; error?: string }> {
  try {
    const { privateKeyToAccount } = await import("viem/accounts");
    const escrow = process.env.ESCROW_ADDRESS as Address;
    if (!escrow || !process.env.PRIMARY_AGENT_PRIVATE_KEY || !process.env.BACKUP_AGENT_PRIVATE_KEY) {
      return { primary: { address: "0x0" as Address, quarantined: false }, backup: { address: "0x0" as Address, quarantined: false }, error: "agent env not configured" };
    }
    const norm = (k: string) => (k.startsWith("0x") ? k : `0x${k}`) as `0x${string}`;
    const primary = privateKeyToAccount(norm(process.env.PRIMARY_AGENT_PRIVATE_KEY)).address;
    const backup = privateKeyToAccount(norm(process.env.BACKUP_AGENT_PRIVATE_KEY)).address;
    // base sepolia is a CCTP chain — use its public client
    const { createPublicClient, http } = await import("viem");
    const { baseSepolia } = await import("viem/chains");
    const client = createPublicClient({ chain: baseSepolia, transport: http("https://sepolia.base.org") });
    const [pq, bq] = await Promise.all([
      client.readContract({ address: escrow, abi: escrowAbi, functionName: "quarantined", args: [primary] }),
      client.readContract({ address: escrow, abi: escrowAbi, functionName: "quarantined", args: [backup] }),
    ]);
    return { primary: { address: primary, quarantined: pq }, backup: { address: backup, quarantined: bq } };
  } catch (e) {
    return { primary: { address: "0x0" as Address, quarantined: false }, backup: { address: "0x0" as Address, quarantined: false }, error: String(e instanceof Error ? e.message : e).slice(0, 120) };
  }
}

export async function runPreflight(input: CctpFields, ambiguous: string[] = [], identity: { owner?: Address; client?: Address } = {}, opts: { escrowLocked?: boolean } = {}): Promise<Preflight> {
  const checks: PreflightCheck[] = [];
  const add = (id: string, label: string, status: CheckStatus, detail: string) => checks.push({ id, label, status, detail });
  const missing: string[] = [];
  const mode = input.mode ?? (() => {
    const initialSrc = resolveChain(input.src), initialDst = resolveChain(input.dst);
    return initialSrc && initialDst && initialSrc === initialDst ? "DIRECT_TRANSFER" : "CROSS_CHAIN_BRIDGE";
  })();
  const fields: CctpFields = { ...input, mode };
  const asset: "USDC" | "ETH" | "LREACT" = fields.asset === "ETH" ? "ETH" : fields.asset === "LREACT" ? "LREACT" : "USDC";
  fields.asset = asset;
  const assetDecimals = asset === "USDC" ? 6 : 18;
  const assetMaxDecimals = asset === "USDC" ? 6 : 8;
  const assetUnit = asset === "LREACT" ? "lREACT" : asset;
  const src = resolveChain(fields.src);
  let dst = resolveChain(fields.dst);
  if (mode === "DIRECT_TRANSFER" && src && src !== "unsupported" && !fields.dst) {
    fields.dst = src;
    dst = src;
  }
  if (!fields.src) missing.push("source chain");
  if (mode === "CROSS_CHAIN_BRIDGE" && !fields.dst) missing.push("destination chain");
  if (!fields.amount) missing.push("amount");
  if (!fields.recipient && mode !== "CROSS_CHAIN_BRIDGE") missing.push("recipient address");
  const unsupported = src === "unsupported" || dst === "unsupported";
  const routeValid = !!src && !!dst && src !== "unsupported" && dst !== "unsupported"
    && (mode === "DIRECT_TRANSFER" ? src === dst : src !== dst);
  const amountValid = !!fields.amount && new RegExp(`^\\d+(\\.\\d{1,${assetMaxDecimals}})?$`).test(fields.amount) && Number(fields.amount) > 0
    && (asset === "ETH" ? Number(fields.amount) <= 10 : asset === "LREACT" ? Number(fields.amount) <= Number(process.env.LREACT_MAX || 1000) : Number(fields.amount) <= MAX_USDC);
  const amountRaw = amountValid ? parseUnits(fields.amount!, assetDecimals) : null;
  const fieldProblems = [
    missing.length ? `Missing: ${missing.join(", ")}` : "",
    ambiguous.length ? `Ambiguous: ${ambiguous.join("; ")}` : "",
    unsupported ? `Only Base Sepolia, Unichain Sepolia and Reactive Lasna are enabled (got "${src === "unsupported" ? fields.src : fields.dst}").` : "",
    !routeValid && !unsupported ? mode === "DIRECT_TRANSFER" ? "A direct transfer must use the same source and destination chain." : "A bridge must use two different supported chains." : "",
    fields.amount && !amountValid ? `Amount must be positive, use at most ${assetMaxDecimals} decimals, and not exceed ${asset === "ETH" ? "10 ETH" : asset === "LREACT" ? `${process.env.LREACT_MAX || 1000} lREACT` : `${MAX_USDC} USDC`}.` : "",
  ].filter(Boolean);
  add("fields", "Transfer fields and supported route", fieldProblems.length ? "fail" : "pass",
    fieldProblems.length ? fieldProblems.join(" ") : mode === "DIRECT_TRANSFER" ? "Direct transfer fields are complete." : "Bridge fields name two supported chains.");

  // Testnet auto-revive: clear a stale quarantine before the verdict so a failover-tested Primary
  // never blocks a new task (no-op on mainnet or when the admin key is not configured).
  await autoRevivePrimaryIfNeeded("pre-flight check").catch(() => false);
  const agents = await workerAgentStatus();
  const quarantinedRoles = [agents.primary.quarantined ? "Primary" : "", agents.backup.quarantined ? "Backup" : ""].filter(Boolean);
  add("agents", "Worker agents active (not quarantined)",
    agents.error ? "warn" : quarantinedRoles.length ? "fail" : "pass",
    agents.error
      ? `Could not read on-chain agent status (${agents.error}); execution will re-verify before locking.`
      : quarantinedRoles.length
        ? `${quarantinedRoles.join(" and ")} agent is quarantined on-chain after missed heartbeats. The escrow admin can revive it from the SnowMoon web app (Workforce -> Revive, one wallet signature). New tasks cannot lock until revived — nothing will be sent.`
        : "Primary and Backup agents are active on-chain.");

  const srcChain = src && src !== "unsupported" ? src : null;
  const dstChain = dst && dst !== "unsupported" ? dst : null;
  const validFields = !fieldProblems.length && !!srcChain && !!dstChain && !!amountRaw;
  let quote: Quote | null = null;
  let wallet: Address | null = null;
  let walletReady = false;
  let needsWalletSetup = false;
  if (!validFields) {
    add("wallet", "Owner SnowMoon Wallet", "skip", "Complete the transfer fields first.");
  } else if (!walletCryptoConfigured()) {
    add("wallet", "Owner SnowMoon Wallet", "fail", "SnowMoon wallet vault is not configured on the agent (WALLET_ENCRYPTION_KEY missing).");
  } else if (!identity.owner && !identity.client) {
    add("wallet", "Owner SnowMoon Wallet", "fail", "Connect the external wallet that owns your SnowMoon Wallet.");
  } else {
    try {
      const isCctpUsdc = mode === "CROSS_CHAIN_BRIDGE" && asset === "USDC" && srcChain !== "reactive-lasna" && dstChain !== "reactive-lasna";
      const [foundWallet, foundQuote] = await Promise.all([
        withTimeout(
          identity.owner ? getUserNativeWallet(identity.owner) : identity.client ? ownerForNativeWallet(identity.client).then((o) => o ? { address: identity.client! } : null) : Promise.resolve(null),
          8_000,
          "SnowMoon wallet lookup",
        ),
        isCctpUsdc && validFields && srcChain && dstChain && amountRaw
          ? feeQuote(srcChain as CctpChainId, dstChain as CctpChainId, amountRaw).catch(() => null)
          : Promise.resolve(null),
      ]);
      quote = foundQuote;
      wallet = foundWallet?.address ?? null;
      walletReady = !!wallet;
      if (!wallet && identity.owner) needsWalletSetup = true;
      add("wallet", "Owner SnowMoon Wallet", walletReady ? "pass" : "fail",
        wallet
          ? `${wallet} is ready — one unified EOA across Base Sepolia, Unichain Sepolia and Reactive Lasna.`
          : identity.owner ? "Create your 1-click SnowMoon Wallet before executing this transfer." : "The task client is not a known SnowMoon Wallet.");
    } catch (e) {
      add("wallet", "Owner SnowMoon Wallet", "fail", `Wallet vault error: ${String(e instanceof Error ? e.message : e).slice(0, 160)}`);
    }
  }

  if (walletReady && wallet && srcChain && amountRaw && asset === "LREACT") {
    // Native lREACT on Reactive Lasna: the same token pays both the amount and gas;
    // the 0.01 USDC watchdog fee is still required on Base Sepolia.
    try {
      const [lasnaBalance, baseUsdc] = await Promise.all([
        nativePublicClient("reactive-lasna").getBalance({ address: wallet }),
        rpcClient("base-sepolia").readContract({ address: CCTP_CHAINS["base-sepolia"].usdc, abi: erc20Abi, functionName: "balanceOf", args: [wallet] }),
      ]);
      const gasHeadroom = parseUnits("0.01", 18);
      const need = amountRaw + gasHeadroom;
      const shortfall = lasnaBalance < need ? need - lasnaBalance : 0n;
      const feeShort = !opts.escrowLocked && baseUsdc < WATCHDOG_FEE_RAW ? WATCHDOG_FEE_RAW - baseUsdc : 0n;
      const details = [`Reactive Lasna: has ${formatUnits(lasnaBalance, 18)} lREACT, needs ${formatUnits(need, 18)} (amount + gas)${shortfall ? ` (shortfall ${formatUnits(shortfall, 18)} lREACT)` : ""}.`];
      if (feeShort) details.push(`Base Sepolia watchdog fee: has ${formatUnits(baseUsdc, 6)} USDC, needs ${WATCHDOG_FEE} USDC (shortfall ${formatUnits(feeShort, 6)} USDC).`);
      else if (!opts.escrowLocked) details.push(`Base Sepolia watchdog fee 0.01 USDC covered.`);
      add("src-usdc", "Official lREACT balance on Reactive Lasna", shortfall || feeShort ? "fail" : "pass", details.join(" "));
    } catch (e) {
      add("src-usdc", "Official lREACT balance on Reactive Lasna", "fail", `Could not read the required balances: ${String(e instanceof Error ? e.message : e).slice(0, 160)}.`);
    }
  } else if (walletReady && wallet && srcChain && amountRaw && asset === "ETH") {
    // Native ETH transfer: balance must cover the amount itself plus gas headroom; the 0.01 USDC
    // watchdog fee is still required on Base Sepolia (escrow budget is USDC).
    try {
      const [nativeBalance, baseUsdc] = await Promise.all([
        rpcClient(srcChain as CctpChainId).getBalance({ address: wallet }),
        rpcClient("base-sepolia").readContract({ address: CCTP_CHAINS["base-sepolia"].usdc, abi: erc20Abi, functionName: "balanceOf", args: [wallet] }),
      ]);
      const gasHeadroom = parseUnits("0.0002", 18);
      const need = amountRaw + gasHeadroom;
      const shortfall = nativeBalance < need ? need - nativeBalance : 0n;
      const feeShort = !opts.escrowLocked && baseUsdc < WATCHDOG_FEE_RAW ? WATCHDOG_FEE_RAW - baseUsdc : 0n;
      const details = [`${CCTP_CHAINS[srcChain as CctpChainId].label}: has ${formatUnits(nativeBalance, 18)} ETH, needs ${formatUnits(need, 18)} (amount + gas)${shortfall ? ` (shortfall ${formatUnits(shortfall, 18)} ETH)` : ""}.`];
      if (feeShort) details.push(`Base Sepolia watchdog fee: has ${formatUnits(baseUsdc, 6)} USDC, needs ${WATCHDOG_FEE} USDC (shortfall ${formatUnits(feeShort, 6)} USDC).`);
      else if (!opts.escrowLocked) details.push(`Base Sepolia watchdog fee 0.01 USDC covered.`);
      add("src-usdc", `Official ETH balance on ${CCTP_CHAINS[srcChain as CctpChainId].label}`, shortfall || feeShort ? "fail" : "pass", details.join(" "));
    } catch (e) {
      add("src-usdc", `Official ETH balance on ${CCTP_CHAINS[srcChain as CctpChainId].label}`, "fail", `Could not read the required balances: ${String(e instanceof Error ? e.message : e).slice(0, 160)}.`);
    }
  } else if (walletReady && wallet && srcChain && amountRaw) {
    try {
      const [sourceBalance, baseBalance] = await Promise.all([
        rpcClient(srcChain as CctpChainId).readContract({ address: CCTP_CHAINS[srcChain as CctpChainId].usdc, abi: erc20Abi, functionName: "balanceOf", args: [wallet] }),
        srcChain === "base-sepolia"
          ? rpcClient(srcChain as CctpChainId).readContract({ address: CCTP_CHAINS[srcChain as CctpChainId].usdc, abi: erc20Abi, functionName: "balanceOf", args: [wallet] })
          : rpcClient("base-sepolia").readContract({ address: CCTP_CHAINS["base-sepolia"].usdc, abi: erc20Abi, functionName: "balanceOf", args: [wallet] }),
      ]);
      const feeKnown = mode !== "CROSS_CHAIN_BRIDGE" || !!quote;
      const maxFeeRaw = mode === "CROSS_CHAIN_BRIDGE" ? BigInt(quote?.maxFeeRaw ?? "0") : 0n;
      // When the watchdog fee is already locked in escrow it has left the wallet — demanding it again
      // double-counts 0.01 USDC and falsely blocks "bridge all" executions.
      const need = amountRaw + maxFeeRaw + (opts.escrowLocked ? 0n : WATCHDOG_FEE_RAW);
      const sourceShortfall = sourceBalance < need ? need - sourceBalance : 0n;
      const baseFeeShortfall = opts.escrowLocked ? 0n : baseBalance < WATCHDOG_FEE_RAW ? WATCHDOG_FEE_RAW - baseBalance : 0n;
      const details = [`${CCTP_CHAINS[srcChain as CctpChainId].label}: has ${formatUnits(sourceBalance, 6)} USDC, needs ${formatUnits(need, 6)}${sourceShortfall ? ` (shortfall ${formatUnits(sourceShortfall, 6)} USDC)` : ""}.`];
      if (srcChain !== "base-sepolia") details.push(`Base Sepolia watchdog fee: has ${formatUnits(baseBalance, 6)}, needs ${WATCHDOG_FEE}${baseFeeShortfall ? ` (shortfall ${formatUnits(baseFeeShortfall, 6)} USDC)` : ""}.`);
      if (!feeKnown) details.push("CCTP max fee unavailable; bridge cannot proceed.");
      add("src-usdc", `Official USDC balance on ${CCTP_CHAINS[srcChain as CctpChainId].label}`, sourceShortfall || baseFeeShortfall || !feeKnown ? "fail" : "pass", details.join(" "));
    } catch (e) {
      add("src-usdc", `Official USDC balance on ${CCTP_CHAINS[srcChain as CctpChainId].label}`, "fail", `Could not read the required USDC balances: ${String(e instanceof Error ? e.message : e).slice(0, 160)}.`);
    }
  } else {
    add("src-usdc", "Official USDC source balance", "skip", "Requires complete fields and a Circle wallet on the involved chains.");
  }

  if (walletReady && wallet && srcChain && dstChain) {
    const details: string[] = [];
    let gasPass = true;
    if (asset === "LREACT") {
      // On Reactive Lasna the transfer amount and gas are the same token — already covered by the balance check.
      add("gas", "Native gas for transfer and escrow", "pass", `lREACT on Reactive Lasna pays its own gas; covered by the balance check above. SnowMoon wallet ${wallet}.`);
    } else {
      const gasIds = new Set<CctpChainId>([srcChain as CctpChainId, "base-sepolia"]);
      if (mode === "CROSS_CHAIN_BRIDGE") gasIds.add(dstChain as CctpChainId);
      await Promise.all([...gasIds].map(async (id) => {
        try {
          const balance = await rpcClient(id).getBalance({ address: wallet! });
          const shortfall = balance < MIN_ETH_GAS ? MIN_ETH_GAS - balance : 0n;
          if (shortfall) gasPass = false;
          details.push(`${CCTP_CHAINS[id].label}: ${formatUnits(balance, 18)} ETH, needs ${formatUnits(MIN_ETH_GAS, 18)}${shortfall ? ` (deposit ${formatUnits(shortfall, 18)} ETH)` : ""}`);
        } catch (e) {
          gasPass = false;
          details.push(`${CCTP_CHAINS[id].label}: RPC read failed (${String(e instanceof Error ? e.message : e).slice(0, 100)})`);
        }
      }));
      add("gas", "Native gas for transfer and escrow", gasPass ? "pass" : "fail", `SnowMoon wallet ${wallet}. ${details.join("; ")}.`);
    }
  } else {
    add("gas", "Native gas for transfer and escrow", "skip", "Requires complete fields and a SnowMoon wallet on the involved chains.");
  }

  let recipient: Address | null = null;
  let isSelfBridge = false;
  const selfRequested = fields.recipient === "self";
  const selfDefault = !fields.recipient && mode === "CROSS_CHAIN_BRIDGE";
  if ((selfRequested || selfDefault) && wallet) {
    recipient = getAddress(wallet);
    isSelfBridge = true;
    fields.recipient = recipient;
    add("recipient", "Recipient address and destination", "pass",
      `${recipient} · your own SnowMoon Wallet (Self-Bridge) — verified on both chains.`);
  } else if ((selfRequested || selfDefault) && !wallet) {
    add("recipient", "Recipient address and destination", "skip", "Resolves to your SnowMoon Wallet once the wallet check passes.");
  } else if (!fields.recipient) {
    add("recipient", "Recipient address and destination", "fail", "Enter a full 42-character 0x recipient address.");
  } else if (!isAddress(fields.recipient, { strict: false })) {
    add("recipient", "Recipient address and destination", "fail", "Not a valid 42-character EVM address.");
  } else {
    const raw = fields.recipient;
    const mixed = /[a-f]/.test(raw) && /[A-F]/.test(raw);
    // Capitalization never changes the destination — only the hex digits do. Instead of
    // blocking on a checksum-case mismatch, auto-normalize and warn the user to verify digits.
    const checksumFixed = mixed && !isAddress(raw, { strict: true });
    const checksumNote = checksumFixed ? " (checksum capitalization auto-corrected — digits unchanged, but double-check them before confirming)" : "";
    if (BURN_ADDRESSES.has(raw.toLowerCase())) {
      add("recipient", "Recipient address and destination", "fail", "Zero / burn address: funds would be lost forever.");
    } else if (DENYLIST.has(raw.toLowerCase())) {
      add("recipient", "Recipient address and destination", "fail", "Address is on SnowMoon's blocked-address list.");
    } else if (dstChain && dstChain !== "reactive-lasna" && KNOWN_CONTRACTS(dstChain).has(raw.toLowerCase())) {
      add("recipient", "Recipient address and destination", "fail", "That is a USDC/CCTP system contract; tokens sent there are unrecoverable.");
    } else if (!dstChain) {
      add("recipient", "Recipient address and destination", "fail", "A supported destination chain is required before verifying the recipient.");
    } else {
      recipient = getAddress(raw);
      const dstClient = dstChain === "reactive-lasna" ? nativePublicClient("reactive-lasna") : rpcClient(dstChain);
      const dstLabel = chainLabel(dstChain);
      const code = await dstClient.getCode({ address: recipient }).catch(() => "error" as const);
      if (code === "error") {
        add("recipient", "Recipient address and destination", "fail", `Could not read ${dstLabel} RPC; refusing to guess.`);
      } else if (!code || code === "0x") {
        add("recipient", "Recipient address and destination", checksumFixed ? "warn" : "pass", `${recipient} · EOA verified on ${dstLabel}.${checksumNote}`);
      } else if (code.startsWith("0xef0100")) {
        add("recipient", "Recipient address and destination", "warn", `${recipient} is an EIP-7702 delegated wallet on ${dstLabel}; allowed, but double-check you control it.${checksumNote}`);
      } else {
        add("recipient", "Recipient address and destination", "warn", `${recipient} has contract code on ${dstLabel} (${(code.length - 2) / 2} bytes); allowed, but verify the contract can receive the funds.${checksumNote}`);
      }
    }
  }

  if (mode === "CROSS_CHAIN_BRIDGE") {
    if (srcChain && dstChain && routeValid) {
      const [srcTm, dstMt] = await Promise.all([
        rpcClient(srcChain as CctpChainId).getCode({ address: TOKEN_MESSENGER_V2 }).catch(() => undefined),
        rpcClient(dstChain as CctpChainId).getCode({ address: MESSAGE_TRANSMITTER_V2 }).catch(() => undefined),
      ]);
      const live = !!srcTm && srcTm !== "0x" && !!dstMt && dstMt !== "0x";
      if (!live) {
        add("cctp", "CCTP V2 contracts and Iris fee (bridge only)", "fail", "Could not confirm CCTP V2 contract bytecode via official RPCs.");
      } else if (!quote) {
        // Amount unresolved or quote pending — never a red X and never blamed on Iris.
        add("cctp", "CCTP V2 contracts and Iris fee (bridge only)", "skip",
          `TokenMessengerV2 on ${CCTP_CHAINS[srcChain as CctpChainId].label} and MessageTransmitterV2 on ${CCTP_CHAINS[dstChain as CctpChainId].label} have bytecode. Iris fee quote resolves once the amount is known; if the fast-fee endpoint is unreachable the transfer falls back to standard finality with zero fast fee.`);
      } else {
        add("cctp", "CCTP V2 contracts and Iris fee (bridge only)", "pass",
          `TokenMessengerV2 on ${CCTP_CHAINS[srcChain as CctpChainId].label} and MessageTransmitterV2 on ${CCTP_CHAINS[dstChain as CctpChainId].label} have bytecode. ${quote.note ? `${quote.note} Fee ${quote.feeBps} bps; max ${quote.maxFee} USDC.` : `Iris fast-transfer fee ${quote.feeBps} bps; max ${quote.maxFee} USDC.`}`);
      }
    } else {
      add("cctp", "CCTP V2 contracts and Iris fee (bridge only)", "skip", "Requires two different supported chains.");
    }
  }

  const spec: CctpSpec | null = validFields && recipient && checks.every((c) => c.status !== "fail")
    ? { mode, src: srcChain!, dst: dstChain!, amount: formatUnits(amountRaw!, assetDecimals), recipient, asset } : null;
  const ok = !!spec && checks.every((c) => c.status !== "fail");
  return {
    ok, missing, ambiguous,
    fields: { ...fields, ...(srcChain ? { src: srcChain } : {}), ...(dstChain ? { dst: dstChain } : {}), ...(recipient ? { recipient } : {}) },
    spec: ok ? spec : null, checks, quote, wallet, needsWalletSetup, faucetUrl: CIRCLE_FAUCET_URL, checkedAt: new Date().toISOString(), isSelfBridge,
  };
}

// ---------- execution with durable checkpoints ----------
export type CctpStage = "PREFLIGHT_OK" | "ESCROW_LOCKED" | "BURN_VERIFIED" | "ATTESTATION_READY" | "MINT_VERIFIED" | "DELIVERY_VERIFIED";
const LEGACY_STAGE: Record<string, CctpStage> = { NEW: "ESCROW_LOCKED", BURN_SUBMITTED: "BURN_VERIFIED", MINT_SUBMITTED: "MINT_VERIFIED", TRANSFER_DELIVERED: "DELIVERY_VERIFIED" };
/** Checkpoints written before the stage rename keep working. */
export function normalizeCheckpoint<T extends { stage: string; history: { stage: string }[] } | null>(cp: T): T {
  if (!cp) return cp;
  cp.stage = LEGACY_STAGE[cp.stage] ?? cp.stage;
  for (const h of cp.history) h.stage = LEGACY_STAGE[h.stage] ?? h.stage;
  const spec = (cp as T & { spec?: Partial<CctpSpec> }).spec;
  if (spec?.src && spec.dst && !spec.mode) spec.mode = spec.src === spec.dst ? "DIRECT_TRANSFER" : "CROSS_CHAIN_BRIDGE";
  return cp;
}
export interface TxStep { circleId?: string; tx?: Hex; block?: string; verified?: boolean; by?: string; at?: string; note?: string }
export interface AttestationStep { message: Hex; attestation: Hex; nonce: Hex; signers: Address[]; threshold: number | null; at: string; by: string }
export interface SplitLegCheckpoint {
  key: string;
  percent: number;
  amount: string;
  action: SplitLegAction;
  src: ChainId;
  dst: ChainId;
  recipient?: Address;
  ensName?: string;
  retained?: boolean;
  delivery?: TxStep;
  verified?: boolean;
}
export interface SplitBridgeCheckpoint {
  src: CctpChainId;
  dst: CctpChainId;
  amount: string;
  quote: Quote;
  approve?: TxStep;
  burn?: TxStep;
  attestation?: AttestationStep;
  mint?: TxStep;
}
export interface SplitCheckpoint {
  totalAmount: string;
  legs: SplitLegCheckpoint[];
  bridge?: SplitBridgeCheckpoint;
}
export interface Checkpoint {
  v: 1; taskId: string; spec: CctpSpec; stage: CctpStage; wallet: Address; quote: Quote;
  approve?: TxStep; burn?: TxStep; attestation?: AttestationStep;
  mint?: TxStep; delivery?: TxStep; settle?: TxStep; failover?: { reactiveTx?: string; callbackTx?: string; at: string };
  split?: SplitCheckpoint;
  history: { stage: string; at: string; by: string }[];
  explorers: { src: string; dst: string };
}

const memory = new Map<string, Checkpoint>();
let ns = "default";
export function setCheckpointNamespace(escrow: string) { ns = escrow.toLowerCase(); }
const cpKey = (id: string) => `cctp:${ns}:${id}`;

export async function loadCheckpoint(id: string): Promise<Checkpoint | null> {
  const raw = await kvGet(cpKey(id));
  if (raw) { try { const c = normalizeCheckpoint(JSON.parse(raw) as Checkpoint); memory.set(id, c); return c; } catch { /* fall through */ } }
  return normalizeCheckpoint(memory.get(id) ?? null);
}
async function save(cp: Checkpoint) { memory.set(cp.taskId, cp); await kvSet(cpKey(cp.taskId), JSON.stringify(cp)); }
export async function saveCheckpoint(cp: Checkpoint) { await save(cp); }
export async function noteFailover(id: string, f: { reactiveTx?: string; callbackTx?: string }) {
  const cp = await loadCheckpoint(id);
  if (!cp || cp.failover?.callbackTx) return;
  cp.failover = { ...f, at: new Date().toISOString() };
  await save(cp);
}
export async function recordAutoSettlement(id: string, tx: Hex, block: string) {
  const cp = await loadCheckpoint(id);
  if (!cp) throw new Error(`missing execution checkpoint for task #${id}`);
  cp.settle = { tx, block, verified: true, by: "Circle Agent Wallet", at: new Date().toISOString() };
  await save(cp);
}
export async function recordAutoSettlementSubmitted(id: string, circleId: string) {
  const cp = await loadCheckpoint(id);
  if (!cp) throw new Error(`missing execution checkpoint for task #${id}`);
  cp.settle = { ...cp.settle, circleId, by: "Circle Agent Wallet", at: new Date().toISOString() };
  await save(cp);
}

export class PreflightBlocked extends Error { constructor(readonly preflight: Preflight) { super(preflight.checks.filter((c) => c.status === "fail").map((c) => `${c.label}: ${c.detail}`).join(" · ") || "pre-flight failed"); } }
export class AgentHalted extends Error { constructor() { super("agent halted"); } }

export interface RunCtx {
  taskId: bigint; role: "primary" | "backup"; agentLabel: string; spec: CctpSpec; signal: AbortSignal; client?: Address;
  active: () => boolean; push: (level: "info" | "ok" | "warn" | "alert" | "reactive", text: string) => void;
  afterBurnVerified?: () => Promise<void> | void;
  /** Re-reads the task from the escrow on Base; returns a one-line proof of the lock. */
  verifyEscrowLock?: () => Promise<string>;
  /** Decodes a failure through Reactive MCP explain_error and logs it. */
  explain?: (where: string, err: unknown) => Promise<void>;
}

/** Unified receipt verification across CCTP chains and Reactive Lasna. */
async function verifyTxOnchain(chain: ChainId, hash: Hex): Promise<{ ok: boolean; block: string }> {
  if (chain === "reactive-lasna") {
    try {
      const r = await nativeConfirm("reactive-lasna", hash);
      return { ok: true, block: r.block };
    } catch { return { ok: false, block: "0" }; }
  }
  return verifyOnRpc(chain, hash);
}

function chainPublicClient(chain: ChainId) {
  return chain === "reactive-lasna" ? nativePublicClient("reactive-lasna") : rpcClient(chain);
}

function chainExplorerTx(chain: ChainId, tx: string): string {
  return chain === "reactive-lasna" ? `${NATIVE_CHAINS["reactive-lasna"].explorer}/tx/${tx}` : `${CCTP_CHAINS[chain].explorer}/tx/${tx}`;
}

const messageTransmitterAbi = [
  { type: "function", name: "usedNonces", stateMutability: "view", inputs: [{ name: "", type: "bytes32" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "isEnabledAttester", stateMutability: "view", inputs: [{ name: "", type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "receiveMessage", stateMutability: "nonpayable", inputs: [{ name: "message", type: "bytes" }, { name: "attestation", type: "bytes" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "signatureThreshold", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
] as const;

const b32 = (a: Address) => pad(a, { size: 32 }) as Hex;
const explorerTx = (chain: ChainId, tx: string) => chainExplorerTx(chain, tx);

export async function runCctp(ctx: RunCtx): Promise<{ markdown: string; sha256: string; checkpoint: Checkpoint }> {
  const id = ctx.taskId.toString();
  const { spec } = ctx;
  const srcCctp = spec.src !== "reactive-lasna" ? CCTP_CHAINS[spec.src as CctpChainId] : null;
  const dstCctp = spec.dst !== "reactive-lasna" ? CCTP_CHAINS[spec.dst as CctpChainId] : null;
  const S = { label: chainLabel(spec.src), usdc: srcCctp?.usdc, domain: srcCctp?.domain ?? -1, explorer: spec.src === "reactive-lasna" ? NATIVE_CHAINS["reactive-lasna"].explorer : srcCctp!.explorer };
  const D = { label: chainLabel(spec.dst), usdc: dstCctp?.usdc, domain: dstCctp?.domain ?? -1, explorer: spec.dst === "reactive-lasna" ? NATIVE_CHAINS["reactive-lasna"].explorer : dstCctp!.explorer };
  const by = ctx.agentLabel;
  const guard = () => { if (ctx.signal.aborted || !ctx.active()) throw new AgentHalted(); };
  const key = (step: string) => `snowmoon:${ns}:${id}:${step}`;
  void key; // idempotency-key derivation is a Circle-era artifact; native exactly-once comes from checkpointed tx hashes
  const tag = `#${id}`;
  // The task client must be a SnowMoon Native Wallet we can decrypt in memory — that is the
  // only key that ever signs execution transactions.
  let signer: PrivateKeyAccount | null = ctx.client ? await nativeSigningAccountForAddress(ctx.client) : null;
  if (!signer && ctx.client) {
    // Fallback for tasks locked by the owner directly: the client IS the wallet address.
    const owner = await ownerForNativeWallet(ctx.client).catch(() => null);
    if (owner) signer = await nativeSigningAccountForAddress(ctx.client);
  }
  if (!signer) throw new Error(`task client ${ctx.client ?? "unknown"} is not a SnowMoon Native Wallet — cannot sign execution`);

  let cp = await loadCheckpoint(id);
  if (cp) {
    ctx.push("info", `${tag} ${spec.mode === "DIRECT_TRANSFER" ? "Execution" : "CCTP"} checkpoint loaded: ${cp.stage}${cp.burn?.tx ? ` (burn ${cp.burn.tx.slice(0, 10)}… verified=${!!cp.burn.verified})` : ""} -> ${by} resumes from here, nothing is redone`);
  } else {
    ctx.push("info", `${tag} Pre-flight re-check before any funds move (official RPCs)…`);
    const pf = await runPreflight({ src: spec.src, dst: spec.dst, amount: spec.amount, recipient: spec.recipient, asset: spec.asset }, [], ctx.client ? { client: ctx.client } : {}, { escrowLocked: true });
    if (!pf.ok || (!pf.quote && spec.mode === "CROSS_CHAIN_BRIDGE") || !pf.wallet) throw new PreflightBlocked(pf);
    if (pf.wallet.toLowerCase() !== signer.address.toLowerCase()) throw new Error(`pre-flight wallet ${pf.wallet} does not match signing wallet ${signer.address}`);
    const amountRaw = parseUnits(spec.amount, 6);
    const quote = pf.quote ?? { feeBps: 0, maxFee: "0", burnAmount: spec.amount, finality: 0, amountRaw: amountRaw.toString(), maxFeeRaw: "0", burnRaw: amountRaw.toString() };
    ctx.push("ok", `${tag} Pre-flight passed: ${pf.checks.filter((c) => c.status === "pass").length}/${pf.checks.length} checks · ${spec.mode === "DIRECT_TRANSFER" ? "direct transfer" : `burn ${quote.burnAmount} USDC (max fee ${quote.maxFee})`} from SnowMoon wallet ${pf.wallet}`);
    cp = { v: 1, taskId: id, spec, stage: "PREFLIGHT_OK", wallet: pf.wallet, quote, history: [{ stage: "PREFLIGHT_OK", at: new Date().toISOString(), by }], explorers: { src: S.explorer, dst: D.explorer } };
    await save(cp);
    const lock = await ctx.verifyEscrowLock?.();
    cp.stage = "ESCROW_LOCKED"; cp.history.push({ stage: "ESCROW_LOCKED", at: new Date().toISOString(), by });
    await save(cp);
    if (lock) ctx.push("ok", `${tag} Escrow lock verified on Base Sepolia official RPC: ${lock} -> checkpoint ESCROW_LOCKED`);
  }
  const mark = async (stage: CctpStage) => { cp!.stage = stage; cp!.history.push({ stage, at: new Date().toISOString(), by }); await save(cp!); };
  const burnRaw = BigInt(cp.quote.burnRaw);

  if (spec.splitLegs?.length) {
    await runSplitWorkflow(ctx, cp!, signer!, mark);
    const markdown = proofReport(cp!);
    return { markdown, sha256: createHash("sha256").update(markdown).digest("hex"), checkpoint: cp! };
  }

  if (spec.mode === "DIRECT_TRANSFER") {
    if (!cp.delivery?.verified) {
      guard();
      if (!cp.delivery?.tx) {
        const assetLabel = spec.asset === "ETH" ? "ETH" : spec.asset === "LREACT" ? "lREACT" : "USDC";
        ctx.push("info", `${tag} Sending exactly ${spec.amount} ${assetLabel} to ${spec.recipient} on ${S.label}…`);
        const onBroadcast = async (hash: Hex) => {
          cp!.delivery = { tx: hash, by, at: new Date().toISOString() };
          await save(cp!);
        };
        const tx = spec.asset === "ETH" || spec.asset === "LREACT"
          ? await nativeTransferGas(spec.src, signer!, spec.recipient, spec.amount, onBroadcast)
          : await nativeTransferUsdc(spec.src as CctpChainId, signer!, spec.recipient, spec.amount, onBroadcast);
        cp.delivery = { ...cp.delivery, tx: tx.txHash, by, at: new Date().toISOString() };
        await save(cp);
        ctx.push("ok", `${tag} Delivery Tx on ${S.label}: ${tx.txHash} (${explorerTx(spec.src, tx.txHash)})`);
      }
      const verified = await verifyTxOnchain(spec.src, cp.delivery.tx!);
      if (!verified.ok) throw new Error(`delivery ${cp.delivery.tx} reverted on ${S.label}`);
      const receipt = await chainPublicClient(spec.src).getTransactionReceipt({ hash: cp.delivery.tx! });
      let paid: boolean;
      if (spec.asset === "ETH" || spec.asset === "LREACT") {
        // Native transfers emit no ERC20 logs — verify the value transfer itself.
        const tx = await chainPublicClient(spec.src).getTransaction({ hash: cp.delivery.tx! });
        paid = tx.to?.toLowerCase() === spec.recipient.toLowerCase()
          && tx.value === parseUnits(spec.amount, 18)
          && tx.from.toLowerCase() === cp!.wallet.toLowerCase();
      } else {
        paid = parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: receipt.logs })
          .some((log) => log.address.toLowerCase() === S.usdc!.toLowerCase()
            && log.args.from.toLowerCase() === cp!.wallet.toLowerCase()
            && log.args.to.toLowerCase() === spec.recipient.toLowerCase()
            && log.args.value === BigInt(cp!.quote.amountRaw));
      }
      const assetLabel = spec.asset === "ETH" ? "ETH" : spec.asset === "LREACT" ? "lREACT" : "USDC";
      if (receipt.status !== "success" || !paid) throw new Error(`delivery ${cp.delivery.tx} not confirmed as ${spec.amount} ${assetLabel} to ${spec.recipient}`);
      cp.delivery.verified = true;
      cp.delivery.block = verified.block;
      await mark("DELIVERY_VERIFIED");
      ctx.push("ok", `${tag} Delivery verified on ${S.label} official RPC: status 1, ${assetLabel} transfer of exactly ${spec.amount} to ${spec.recipient} -> checkpoint DELIVERY_VERIFIED`);
    }
    const markdown = proofReport(cp);
    return { markdown, sha256: createHash("sha256").update(markdown).digest("hex"), checkpoint: cp };
  }

  // 1. approve + burn on source (bridges are USDC-only on CCTP chains — lasna never appears here)
  const srcCctpChain = spec.src as CctpChainId;
  const dstCctpChain = spec.dst as CctpChainId;
  if (!cp.burn?.tx) {
    guard();
    const allowance = await rpcClient(srcCctpChain).readContract({ address: S.usdc!, abi: erc20Abi, functionName: "allowance", args: [cp.wallet, TOKEN_MESSENGER_V2] });
    if (allowance < burnRaw) {
      ctx.push("info", `${tag} Approving TokenMessengerV2 to burn ${cp.quote.burnAmount} USDC on ${S.label} (SnowMoon wallet, no wallet popup)…`);
      const a = cp.approve?.tx ? { txHash: cp.approve.tx }
        : await nativeContractCall(srcCctpChain, signer!, {
          address: S.usdc!, abi: erc20Abi, functionName: "approve",
          args: [TOKEN_MESSENGER_V2, burnRaw],
        }, async (hash) => { cp!.approve = { tx: hash, by }; await save(cp!); });
      const v = await verifyOnRpc(srcCctpChain, a.txHash);
      if (!v.ok) throw new Error(`approve ${a.txHash} reverted on ${S.label}`);
      cp.approve = { tx: a.txHash, block: v.block, verified: true, by, at: new Date().toISOString() };
      await save(cp);
      ctx.push("ok", `${tag} Approve confirmed on ${S.label} (tx: ${a.txHash})`);
    }
    guard();
    ctx.push("info", `${tag} Burning ${cp.quote.burnAmount} USDC on ${S.label} via CCTP V2 depositForBurn -> ${D.label} (domain ${D.domain}, fast finality ${cp.quote.finality})…`);
    const depositForBurnAbi = [
      { type: "function", name: "depositForBurn", stateMutability: "nonpayable",
        inputs: [{ name: "amount", type: "uint256" }, { name: "destinationDomain", type: "uint32" }, { name: "mintRecipient", type: "bytes32" }, { name: "burnToken", type: "address" }, { name: "destinationCaller", type: "bytes32" }, { name: "maxFee", type: "uint256" }, { name: "minFinalityThreshold", type: "uint32" }],
        outputs: [] },
    ] as const;
    const r = cp.burn?.tx ? { txHash: cp.burn.tx }
      : await nativeContractCall(srcCctpChain, signer!, {
        address: TOKEN_MESSENGER_V2, abi: depositForBurnAbi, functionName: "depositForBurn",
        args: [burnRaw, D.domain, b32(cp.wallet), S.usdc!, b32("0x0000000000000000000000000000000000000000"), BigInt(cp.quote.maxFeeRaw), cp.quote.finality],
      }, async (hash) => { cp!.burn = { tx: hash, by }; await save(cp!); });
    cp.burn = { ...cp.burn, tx: r.txHash, by, at: new Date().toISOString() };
    await save(cp);
    ctx.push("ok", `${tag} Burn Tx on ${S.label}: ${r.txHash} (${explorerTx(spec.src, r.txHash)})`);
  }
  if (!cp.burn.verified) {
    const v = await verifyOnRpc(srcCctpChain, cp.burn.tx!);
    if (!v.ok) throw new Error(`burn ${cp.burn.tx} has status 0 on ${S.label}`);
    cp.burn.verified = true; cp.burn.block = v.block; await mark("BURN_VERIFIED");
    ctx.push("ok", `${tag} Burn verified on ${S.label} official RPC: status 1, block ${v.block} -> checkpoint BURN_VERIFIED saved`);
    await ctx.afterBurnVerified?.();
  }
  guard();

  // 2. attestation
  if (!cp.attestation) {
    ctx.push("info", `${tag} Waiting for Circle Iris V2 attestation (domain ${S.domain}, tx ${cp.burn.tx!.slice(0, 10)}…)…`);
    const until = Date.now() + 30 * 60_000;
    let msg: { status?: string; message?: Hex; attestation?: Hex; eventNonce?: string } | undefined;
    let wait = 1500, errors = 0;
    for (;;) {
      guard();
      const res = await fetch(`${IRIS_API}/v2/messages/${S.domain}?transactionHash=${cp.burn.tx}`, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
      // 404 = not indexed yet (normal). 429/5xx/network = back off harder; heartbeats keep running so this wait never triggers a failover.
      if (!res || res.status === 429 || res.status >= 500) {
        errors++;
        if (errors === 3 || errors % 10 === 0) ctx.push("warn", `${tag} Iris V2 API ${res ? `returned ${res.status}` : "unreachable"} (${errors}x) — backing off and retrying, heartbeats stay alive`);
      }
      if (res?.ok) {
        const j = (await res.json()) as { messages?: typeof msg[] };
        msg = j.messages?.[0];
        if (msg?.status === "complete" && msg.message && msg.attestation && msg.attestation !== ("PENDING" as Hex)) break;
      }
      if (Date.now() > until) throw new Error("Iris attestation not ready after 30 min");
      await new Promise((r) => setTimeout(r, wait));
      wait = Math.min(!res || res.status === 429 || res.status >= 500 ? 12_000 : 4_000, Math.round(wait * 1.6));
    }
    const message = msg.message!, attestation = msg.attestation!;
    // CCTP V2 message: version|srcDomain|dstDomain|nonce(32)|sender|recipient|destinationCaller|minFinality|finalityExecuted|body
    const srcDomain = hexToNumber(slice(message, 4, 8)), dstDomain = hexToNumber(slice(message, 8, 12));
    const nonce = slice(message, 12, 44);
    const body = slice(message, 148);
    const burnToken = getAddress(slice(body, 16, 36)), mintRecipient = getAddress(slice(body, 48, 68)), amount = BigInt(slice(body, 68, 100));
    const problems = [
      srcDomain !== S.domain && `source domain ${srcDomain}`, dstDomain !== D.domain && `destination domain ${dstDomain}`,
      burnToken.toLowerCase() !== S.usdc!.toLowerCase() && `burn token ${burnToken}`, mintRecipient.toLowerCase() !== cp.wallet.toLowerCase() && `mint recipient ${mintRecipient}`,
      amount !== burnRaw && `amount ${amount}`,
    ].filter(Boolean);
    if (problems.length) throw new Error(`attestation message does not match the burn: ${problems.join(", ")}`);
    const digest = keccak256(message);
    const sigs = Array.from({ length: Math.floor(size(attestation) / 65) }, (_, i) => slice(attestation, i * 65, i * 65 + 65));
    const signers = await Promise.all(sigs.map((s) => recoverAddress({ hash: digest, signature: s })));
    const pc = rpcClient(dstCctpChain);
    const [threshold, enabled] = await Promise.all([
      pc.readContract({ address: MESSAGE_TRANSMITTER_V2, abi: messageTransmitterAbi, functionName: "signatureThreshold" }).then(Number).catch(() => null),
      Promise.all(signers.map((a) => pc.readContract({ address: MESSAGE_TRANSMITTER_V2, abi: messageTransmitterAbi, functionName: "isEnabledAttester", args: [a] }).catch(() => null))),
    ]);
    const good = enabled.filter((e) => e === true).length;
    if (enabled.some((e) => e === false) || (threshold !== null && good < threshold)) throw new Error(`attestation signers not enabled on ${D.label} (${good}/${threshold ?? "?"})`);
    cp.attestation = { message, attestation, nonce, signers, threshold, at: new Date().toISOString(), by };
    await mark("ATTESTATION_READY");
    ctx.push("ok", `${tag} Iris V2 attestation verified: message matches the burn (domain ${S.domain}->${D.domain}, ${formatUnits(amount, 6)} USDC to Circle EOA), ${good}/${threshold ?? signers.length} signatures from enabled attesters -> checkpoint ATTESTATION_READY`);
  }
  guard();

  // 3. mint on destination
  if (!cp.mint?.verified) {
    if (!cp.mint?.tx) {
      const used = await rpcClient(dstCctpChain).readContract({ address: MESSAGE_TRANSMITTER_V2, abi: messageTransmitterAbi, functionName: "usedNonces", args: [cp.attestation.nonce] });
      if (used !== 0n) {
        cp.mint = { verified: true, by, at: new Date().toISOString(), note: "nonce already used on destination (minted earlier); skipping duplicate receiveMessage" };
        await mark("MINT_VERIFIED");
        ctx.push("warn", `${tag} CCTP nonce already used on ${D.label}: mint happened earlier, not repeating it`);
      } else {
        const att = cp.attestation;
        try {
          const gas = await withBackoff(() => rpcClient(dstCctpChain).estimateContractGas({ address: MESSAGE_TRANSMITTER_V2, abi: messageTransmitterAbi, functionName: "receiveMessage", args: [att.message, att.attestation], account: cp!.wallet }), 4,
            (n, e) => ctx.push("warn", `${tag} receiveMessage gas estimate failed on ${D.label} (try ${n}): ${String((e as Error).message ?? e).split("\n")[0]!.slice(0, 120)} — retrying with backoff / fallback RPC`));
          ctx.push("ok", `${tag} receiveMessage simulated on ${D.label} RPC: ${gas.toString()} gas, will not revert`);
        } catch (e) {
          await ctx.explain?.(`receiveMessage simulation on ${D.label}`, e);
          throw e;
        }
        guard();
        ctx.push("info", `${tag} Minting on ${D.label}: MessageTransmitterV2.receiveMessage (SnowMoon wallet, no wallet popup)…`);
        const r = await nativeContractCall(dstCctpChain, signer!, {
          address: MESSAGE_TRANSMITTER_V2, abi: messageTransmitterAbi, functionName: "receiveMessage",
          args: [cp.attestation.message, cp.attestation.attestation],
        }, async (hash) => { cp!.mint = { tx: hash, by }; await save(cp!); });
        cp.mint = { ...cp.mint, tx: r.txHash, by, at: new Date().toISOString() };
        await save(cp);
        ctx.push("ok", `${tag} Mint Tx on ${D.label}: ${r.txHash} (${explorerTx(spec.dst, r.txHash)})`);
      }
    }
    if (cp.mint.tx && !cp.mint.verified) {
      const v = await verifyOnRpc(dstCctpChain, cp.mint.tx);
      if (!v.ok) throw new Error(`mint ${cp.mint.tx} has status 0 on ${D.label}`);
      cp.mint.verified = true; cp.mint.block = v.block; await mark("MINT_VERIFIED");
      ctx.push("ok", `${tag} Mint verified on ${D.label} official RPC: status 1, block ${v.block} -> checkpoint MINT_VERIFIED`);
    }
  }
  guard();

  // 4. exact payout to recipient
  if (!cp.delivery?.verified) {
    if (!cp.delivery?.tx) {
      const bal = await rpcClient(dstCctpChain).readContract({ address: D.usdc!, abi: erc20Abi, functionName: "balanceOf", args: [cp.wallet] });
      const amountRaw = BigInt(cp.quote.amountRaw);
      if (bal < amountRaw) throw new Error(`SnowMoon wallet holds ${formatUnits(bal, 6)} USDC on ${D.label}, below the ${spec.amount} payout`);
      ctx.push("info", `${tag} Sending exactly ${spec.amount} USDC to ${spec.recipient} on ${D.label}…`);
      const r = await nativeTransferUsdc(dstCctpChain, signer!, spec.recipient, spec.amount, async (hash) => {
        cp!.delivery = { tx: hash, by, at: new Date().toISOString() };
        await save(cp!);
      });
      cp.delivery = { ...cp.delivery, tx: r.txHash, by, at: new Date().toISOString() };
      await save(cp);
      ctx.push("ok", `${tag} Delivery Tx on ${D.label}: ${r.txHash} (${explorerTx(spec.dst, r.txHash)})`);
    }
    const receipt = await rpcClient(dstCctpChain).waitForTransactionReceipt({ hash: cp.delivery.tx!, timeout: 120_000 });
    const paid = parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: receipt.logs })
      .some((l) => l.address.toLowerCase() === D.usdc!.toLowerCase() && l.args.from.toLowerCase() === cp!.wallet.toLowerCase()
        && l.args.to.toLowerCase() === spec.recipient.toLowerCase() && l.args.value === BigInt(cp!.quote.amountRaw));
    if (receipt.status !== "success" || !paid) throw new Error(`delivery ${cp.delivery.tx} not confirmed as ${spec.amount} USDC to ${spec.recipient}`);
    cp.delivery.verified = true; cp.delivery.block = receipt.blockNumber.toString();
    await mark("DELIVERY_VERIFIED");
    ctx.push("ok", `${tag} Delivery verified on ${D.label} official RPC: status 1, USDC Transfer of exactly ${spec.amount} to ${spec.recipient} -> checkpoint DELIVERY_VERIFIED`);
  }

  const markdown = proofReport(cp);
  return { markdown, sha256: createHash("sha256").update(markdown).digest("hex"), checkpoint: cp };
}

type MarkStage = (stage: CctpStage) => Promise<void>;

export function splitAllocation(totalRaw: bigint, legs: CctpSplitLeg[]): { leg: CctpSplitLeg; amountRaw: bigint; amount: string }[] {
  const bps = legs.map((leg) => BigInt(Math.round(leg.percent * 100)));
  let used = 0n;
  return legs.map((leg, index) => {
    const amountRaw = index === legs.length - 1 ? totalRaw - used : (totalRaw * bps[index]!) / 10_000n;
    used += amountRaw;
    return { leg, amountRaw, amount: formatUnits(amountRaw, 6) };
  });
}

async function verifySplitUsdcPayment(chain: CctpChainId, usdc: Address, wallet: Address, recipient: Address, amount: string, tx: Hex): Promise<{ ok: boolean; block: string }> {
  const receipt = await rpcClient(chain).waitForTransactionReceipt({ hash: tx, timeout: 120_000 });
  const paid = parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: receipt.logs })
    .some((log) => log.address.toLowerCase() === usdc.toLowerCase()
      && log.args.from.toLowerCase() === wallet.toLowerCase()
      && log.args.to.toLowerCase() === recipient.toLowerCase()
      && log.args.value === parseUnits(amount, 6));
  return { ok: receipt.status === "success" && paid, block: receipt.blockNumber.toString() };
}

/** Executes a percentage-routed treasury split inside one escrow task/checkpoint. */
async function runSplitWorkflow(ctx: RunCtx, cp: Checkpoint, signer: PrivateKeyAccount, mark: MarkStage): Promise<void> {
  const { spec } = ctx;
  const id = ctx.taskId.toString();
  const tag = `#${id}`;
  const by = ctx.agentLabel;
  const guard = () => { if (ctx.signal.aborted || !ctx.active()) throw new AgentHalted(); };
  const src = spec.src as CctpChainId;
  const srcCfg = CCTP_CHAINS[src];
  if (!srcCfg) throw new Error("split treasury routing currently supports CCTP USDC chains only");

  if (!cp.split) {
    const allocations = splitAllocation(parseUnits(spec.amount, 6), spec.splitLegs!);
    cp.split = {
      totalAmount: spec.amount,
      legs: allocations.map(({ leg, amountRaw, amount }, index) => {
        if (amountRaw <= 0n) throw new Error(`split leg ${index + 1} rounds to zero USDC`);
        const dst = (leg.dst ?? (leg.action === "BRIDGE_AND_SEND" ? (src === "base-sepolia" ? "unichain-sepolia" : "base-sepolia") : src)) as ChainId;
        return {
          key: `leg-${index + 1}`, percent: leg.percent, amount, action: leg.action, src, dst,
          ...(leg.recipient ? { recipient: leg.recipient } : {}), ...(leg.ensName ? { ensName: leg.ensName } : {}),
        };
      }),
    };
    await save(cp);
    ctx.push("info", `${tag} Multi-split treasury plan locked: ${cp.split.legs.map((leg) => `${leg.percent}% ${leg.action === "RETAIN" ? "retain" : leg.action === "DIRECT_TRANSFER" ? "direct" : "bridge"} ${leg.amount} USDC`).join(" · ")}`);
  }
  const split = cp.split!;

  // Retained and same-chain legs settle first; their tx hashes are checkpointed before the bridge begins.
  for (const leg of split.legs.filter((l) => l.action !== "BRIDGE_AND_SEND")) {
    if (leg.verified) continue;
    guard();
    if (leg.action === "RETAIN") {
      leg.retained = true;
      leg.verified = true;
      leg.delivery = { verified: true, note: `retained in SnowMoon wallet on ${chainLabel(leg.src)}`, by, at: new Date().toISOString() };
      await save(cp);
      ctx.push("ok", `${tag} Split leg ${leg.key}: ${leg.amount} USDC (${leg.percent}%) retained on ${chainLabel(leg.src)} — no transfer required`);
      continue;
    }
    if (!leg.recipient) throw new Error(`split leg ${leg.key} is missing its recipient`);
    const chain = leg.src as CctpChainId;
    const cfg = CCTP_CHAINS[chain];
    if (!leg.delivery?.tx) {
      ctx.push("info", `${tag} Split leg ${leg.key}: sending exactly ${leg.amount} USDC (${leg.percent}%) to ${leg.ensName ?? leg.recipient} on ${cfg.label}…`);
      const r = await nativeTransferUsdc(chain, signer, leg.recipient, leg.amount, async (hash) => {
        leg.delivery = { tx: hash, by, at: new Date().toISOString() };
        await save(cp);
      });
      leg.delivery = { ...leg.delivery, tx: r.txHash, by, at: new Date().toISOString() };
      await save(cp);
      ctx.push("ok", `${tag} Split leg ${leg.key} delivery Tx on ${cfg.label}: ${r.txHash} (${explorerTx(chain, r.txHash)})`);
    }
    const verified = await verifySplitUsdcPayment(chain, cfg.usdc, cp.wallet, leg.recipient, leg.amount, leg.delivery.tx!);
    if (!verified.ok) throw new Error(`split leg ${leg.key} delivery ${leg.delivery.tx} not confirmed as ${leg.amount} USDC to ${leg.recipient}`);
    leg.verified = true;
    leg.delivery = { ...leg.delivery, verified: true, block: verified.block };
    await save(cp);
    ctx.push("ok", `${tag} Split leg ${leg.key} verified on ${cfg.label} official RPC: exact ${leg.amount} USDC transfer`);
  }

  const bridgeLegs = split.legs.filter((l) => l.action === "BRIDGE_AND_SEND");
  if (bridgeLegs.length) {
    const dst = bridgeLegs[0]!.dst as CctpChainId;
    if (bridgeLegs.some((l) => l.dst !== dst || l.src !== src)) throw new Error("all bridge split legs must share the same route in one workflow");
    const dstCfg = CCTP_CHAINS[dst];
    const bridgeAmountRaw = bridgeLegs.reduce((sum, leg) => sum + parseUnits(leg.amount, 6), 0n);
    if (!split.bridge) {
      const quote = await feeQuote(src, dst, bridgeAmountRaw);
      split.bridge = { src, dst, amount: formatUnits(bridgeAmountRaw, 6), quote };
      await save(cp);
    }
    const bridge = split.bridge!;
    const burnRaw = BigInt(bridge.quote.burnRaw);

    if (!bridge.burn?.tx) {
      guard();
      const allowance = await rpcClient(src).readContract({ address: srcCfg.usdc, abi: erc20Abi, functionName: "allowance", args: [cp.wallet, TOKEN_MESSENGER_V2] });
      if (allowance < burnRaw) {
        ctx.push("info", `${tag} Split bridge: approving TokenMessengerV2 to burn ${bridge.quote.burnAmount} USDC on ${srcCfg.label}…`);
        const a = bridge.approve?.tx ? { txHash: bridge.approve.tx }
          : await nativeContractCall(src, signer, {
            address: srcCfg.usdc, abi: erc20Abi, functionName: "approve", args: [TOKEN_MESSENGER_V2, burnRaw],
          }, async (hash) => { bridge.approve = { tx: hash, by }; await save(cp); });
        const v = await verifyOnRpc(src, a.txHash);
        if (!v.ok) throw new Error(`split bridge approve ${a.txHash} reverted on ${srcCfg.label}`);
        bridge.approve = { tx: a.txHash, block: v.block, verified: true, by, at: new Date().toISOString() };
        await save(cp);
      }
      guard();
      ctx.push("info", `${tag} Split bridge: burning ${bridge.quote.burnAmount} USDC on ${srcCfg.label} via CCTP V2 -> ${dstCfg.label} for ${bridgeLegs.length} recipient leg${bridgeLegs.length === 1 ? "" : "s"}…`);
      const depositForBurnAbi = [
        { type: "function", name: "depositForBurn", stateMutability: "nonpayable",
          inputs: [{ name: "amount", type: "uint256" }, { name: "destinationDomain", type: "uint32" }, { name: "mintRecipient", type: "bytes32" }, { name: "burnToken", type: "address" }, { name: "destinationCaller", type: "bytes32" }, { name: "maxFee", type: "uint256" }, { name: "minFinalityThreshold", type: "uint32" }],
          outputs: [] },
      ] as const;
      const r = await nativeContractCall(src, signer, {
        address: TOKEN_MESSENGER_V2, abi: depositForBurnAbi, functionName: "depositForBurn",
        args: [burnRaw, dstCfg.domain, b32(cp.wallet), srcCfg.usdc, b32("0x0000000000000000000000000000000000000000"), BigInt(bridge.quote.maxFeeRaw), bridge.quote.finality],
      }, async (hash) => { bridge.burn = { tx: hash, by }; await save(cp); });
      bridge.burn = { ...bridge.burn, tx: r.txHash, by, at: new Date().toISOString() };
      await save(cp);
      ctx.push("ok", `${tag} Split bridge burn Tx on ${srcCfg.label}: ${r.txHash} (${explorerTx(src, r.txHash)})`);
    }
    if (!bridge.burn.verified) {
      const v = await verifyOnRpc(src, bridge.burn.tx!);
      if (!v.ok) throw new Error(`split bridge burn ${bridge.burn.tx} has status 0 on ${srcCfg.label}`);
      bridge.burn.verified = true; bridge.burn.block = v.block;
      await mark("BURN_VERIFIED");
      ctx.push("ok", `${tag} Split bridge burn verified on ${srcCfg.label} official RPC: status 1, block ${v.block}`);
      await ctx.afterBurnVerified?.();
    }
    guard();

    if (!bridge.attestation) {
      ctx.push("info", `${tag} Split bridge: waiting for Circle Iris V2 attestation (domain ${srcCfg.domain}, tx ${bridge.burn.tx!.slice(0, 10)}…)…`);
      const until = Date.now() + 30 * 60_000;
      let msg: { status?: string; message?: Hex; attestation?: Hex; eventNonce?: string } | undefined;
      let wait = 1500, errors = 0;
      for (;;) {
        guard();
        const res = await fetch(`${IRIS_API}/v2/messages/${srcCfg.domain}?transactionHash=${bridge.burn.tx}`, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
        if (!res || res.status === 429 || res.status >= 500) {
          errors++;
          if (errors === 3 || errors % 10 === 0) ctx.push("warn", `${tag} Iris V2 API ${res ? `returned ${res.status}` : "unreachable"} (${errors}x) — backing off; heartbeats stay alive`);
        }
        if (res?.ok) {
          const j = (await res.json()) as { messages?: typeof msg[] };
          msg = j.messages?.[0];
          if (msg?.status === "complete" && msg.message && msg.attestation && msg.attestation !== ("PENDING" as Hex)) break;
        }
        if (Date.now() > until) throw new Error("Iris attestation not ready after 30 min");
        await new Promise((r) => setTimeout(r, wait));
        wait = Math.min(!res || res.status === 429 || res.status >= 500 ? 12_000 : 4_000, Math.round(wait * 1.6));
      }
      const message = msg.message!, attestation = msg.attestation!;
      const srcDomain = hexToNumber(slice(message, 4, 8)), dstDomain = hexToNumber(slice(message, 8, 12));
      const nonce = slice(message, 12, 44);
      const body = slice(message, 148);
      const burnToken = getAddress(slice(body, 16, 36)), mintRecipient = getAddress(slice(body, 48, 68)), amount = BigInt(slice(body, 68, 100));
      const problems = [
        srcDomain !== srcCfg.domain && `source domain ${srcDomain}`, dstDomain !== dstCfg.domain && `destination domain ${dstDomain}`,
        burnToken.toLowerCase() !== srcCfg.usdc.toLowerCase() && `burn token ${burnToken}`, mintRecipient.toLowerCase() !== cp.wallet.toLowerCase() && `mint recipient ${mintRecipient}`,
        amount !== burnRaw && `amount ${amount}`,
      ].filter(Boolean);
      if (problems.length) throw new Error(`split bridge attestation does not match the burn: ${problems.join(", ")}`);
      const digest = keccak256(message);
      const sigs = Array.from({ length: Math.floor(size(attestation) / 65) }, (_, i) => slice(attestation, i * 65, i * 65 + 65));
      const signers = await Promise.all(sigs.map((s) => recoverAddress({ hash: digest, signature: s })));
      const pc = rpcClient(dst);
      const [threshold, enabled] = await Promise.all([
        pc.readContract({ address: MESSAGE_TRANSMITTER_V2, abi: messageTransmitterAbi, functionName: "signatureThreshold" }).then(Number).catch(() => null),
        Promise.all(signers.map((a) => pc.readContract({ address: MESSAGE_TRANSMITTER_V2, abi: messageTransmitterAbi, functionName: "isEnabledAttester", args: [a] }).catch(() => null))),
      ]);
      const good = enabled.filter((e) => e === true).length;
      if (enabled.some((e) => e === false) || (threshold !== null && good < threshold)) throw new Error(`split bridge attestation signers not enabled on ${dstCfg.label} (${good}/${threshold ?? "?"})`);
      bridge.attestation = { message, attestation, nonce, signers, threshold, at: new Date().toISOString(), by };
      await mark("ATTESTATION_READY");
      ctx.push("ok", `${tag} Split bridge Iris V2 attestation verified: ${good}/${threshold ?? signers.length} enabled attesters`);
    }
    guard();

    if (!bridge.mint?.verified) {
      if (!bridge.mint?.tx) {
        const used = await rpcClient(dst).readContract({ address: MESSAGE_TRANSMITTER_V2, abi: messageTransmitterAbi, functionName: "usedNonces", args: [bridge.attestation.nonce] });
        if (used !== 0n) {
          bridge.mint = { verified: true, by, at: new Date().toISOString(), note: "nonce already used on destination (minted earlier); duplicate mint skipped" };
          await mark("MINT_VERIFIED");
        } else {
          ctx.push("info", `${tag} Split bridge: minting on ${dstCfg.label}: MessageTransmitterV2.receiveMessage…`);
          const r = await nativeContractCall(dst, signer, {
            address: MESSAGE_TRANSMITTER_V2, abi: messageTransmitterAbi, functionName: "receiveMessage",
            args: [bridge.attestation.message, bridge.attestation.attestation],
          }, async (hash) => { bridge.mint = { tx: hash, by }; await save(cp); });
          bridge.mint = { ...bridge.mint, tx: r.txHash, by, at: new Date().toISOString() };
          await save(cp);
          ctx.push("ok", `${tag} Split bridge mint Tx on ${dstCfg.label}: ${r.txHash} (${explorerTx(dst, r.txHash)})`);
        }
      }
      if (bridge.mint.tx && !bridge.mint.verified) {
        const v = await verifyOnRpc(dst, bridge.mint.tx);
        if (!v.ok) throw new Error(`split bridge mint ${bridge.mint.tx} has status 0 on ${dstCfg.label}`);
        bridge.mint.verified = true; bridge.mint.block = v.block;
        await mark("MINT_VERIFIED");
        ctx.push("ok", `${tag} Split bridge mint verified on ${dstCfg.label} official RPC: status 1, block ${v.block}`);
      }
    }
    guard();

    for (const leg of bridgeLegs) {
      if (leg.verified) continue;
      if (!leg.recipient) throw new Error(`split leg ${leg.key} is missing its recipient`);
      if (!leg.delivery?.tx) {
        const bal = await rpcClient(dst).readContract({ address: dstCfg.usdc, abi: erc20Abi, functionName: "balanceOf", args: [cp.wallet] });
        if (bal < parseUnits(leg.amount, 6)) throw new Error(`SnowMoon wallet holds ${formatUnits(bal, 6)} USDC on ${dstCfg.label}, below split leg ${leg.key} payout ${leg.amount}`);
        ctx.push("info", `${tag} Split leg ${leg.key}: sending exactly ${leg.amount} USDC (${leg.percent}%) to ${leg.ensName ?? leg.recipient} on ${dstCfg.label}…`);
        const r = await nativeTransferUsdc(dst, signer, leg.recipient, leg.amount, async (hash) => {
          leg.delivery = { tx: hash, by, at: new Date().toISOString() };
          await save(cp);
        });
        leg.delivery = { ...leg.delivery, tx: r.txHash, by, at: new Date().toISOString() };
        await save(cp);
        ctx.push("ok", `${tag} Split leg ${leg.key} delivery Tx on ${dstCfg.label}: ${r.txHash} (${explorerTx(dst, r.txHash)})`);
      }
      const verified = await verifySplitUsdcPayment(dst, dstCfg.usdc, cp.wallet, leg.recipient, leg.amount, leg.delivery.tx!);
      if (!verified.ok) throw new Error(`split leg ${leg.key} delivery ${leg.delivery.tx} not confirmed as ${leg.amount} USDC to ${leg.recipient}`);
      leg.verified = true;
      leg.delivery = { ...leg.delivery, verified: true, block: verified.block };
      await save(cp);
      ctx.push("ok", `${tag} Split leg ${leg.key} verified on ${dstCfg.label} official RPC: exact ${leg.amount} USDC transfer`);
    }
  }

  if (split.legs.every((leg) => leg.verified) && cp.stage !== "DELIVERY_VERIFIED") {
    await mark("DELIVERY_VERIFIED");
    ctx.push("ok", `${tag} Multi-split delivery verified across ${split.legs.length} legs -> checkpoint DELIVERY_VERIFIED`);
  }
}

function proofReport(cp: Checkpoint): string {
  const S = { label: chainLabel(cp.spec.src) }, D = { label: chainLabel(cp.spec.dst) };
  const row = (name: string, chain: ChainId, s?: TxStep) => `| ${name} | ${chainLabel(chain)} | ${s?.tx ? `[${s.tx}](${explorerTx(chain, s.tx)})` : s?.note ?? "—"} | ${s?.block ?? "—"} | ${s?.by ?? "—"} |`;
  const proofAsset = cp.spec.asset === "ETH" ? "ETH" : cp.spec.asset === "LREACT" ? "lREACT" : "USDC";
  if (cp.split) {
    const bridge = cp.split.bridge;
    return [
      `# Multi-Split Treasury Execution · Task #${cp.taskId}`,
      "",
      "## Summary",
      `Routed **${cp.spec.amount} USDC** from **${S.label}** across **${cp.split.legs.length} atomic treasury legs** from SnowMoon Native Wallet \`${cp.wallet}\`: ${cp.split.legs.map((leg) => `**${leg.percent}%** (${leg.amount} USDC) ${leg.action === "RETAIN" ? `retained on ${chainLabel(leg.src)}` : `${leg.action === "DIRECT_TRANSFER" ? "sent" : "bridged"} to \`${leg.ensName ?? leg.recipient}\` on ${chainLabel(leg.dst)}`}`).join("; ")}. Every transaction was re-checked on official chain RPCs.`,
      "",
      "## Proof",
      "| Step | Chain | Transaction | Block | Agent |",
      "|---|---|---|---|---|",
      ...(bridge ? [
        row("Split bridge burn (depositForBurn)", bridge.src, bridge.burn),
        ...(cp.failover?.callbackTx ? [`| Reactive failover | Base Sepolia | ${cp.failover.callbackTx} | — | Reactive Network |`] : []),
        row("Split bridge mint (receiveMessage)", bridge.dst, bridge.mint),
      ] : []),
      ...cp.split.legs.map((leg, index) => row(
        `Split leg ${index + 1} · ${leg.percent}% · ${leg.amount} USDC · ${leg.action === "RETAIN" ? "retain" : `to ${leg.ensName ?? leg.recipient}`}`,
        leg.action === "RETAIN" ? leg.src : leg.dst,
        leg.delivery,
      )),
      "",
      "## Split Allocation",
      "| Leg | Percent | Amount | Action | Destination | Recipient | Status |",
      "|---|---:|---:|---|---|---|---|",
      ...cp.split.legs.map((leg, index) => `| ${index + 1} | ${leg.percent}% | ${leg.amount} USDC | ${leg.action} | ${chainLabel(leg.dst)} | ${leg.action === "RETAIN" ? "SnowMoon wallet" : `\`${leg.ensName ?? leg.recipient}\``} | ${leg.verified ? "verified" : "pending"} |`),
      "",
      ...(bridge?.attestation ? [
        "## Attestation",
        `Circle Iris V2 message nonce \`${bridge.attestation.nonce}\`, ${bridge.attestation.signers.length} signature(s) from enabled attesters (threshold ${bridge.attestation.threshold ?? "?"}).`,
        "",
      ] : []),
      "## Checkpoints",
      ...cp.history.map((h) => `- ${h.at} · ${h.stage} · ${h.by}`),
    ].join("\n");
  }
  if (cp.spec.mode === "DIRECT_TRANSFER") {
    return [
      `# Direct ${proofAsset} Transfer · Task #${cp.taskId}`,
      "",
      "## Summary",
      `Delivered **${cp.spec.amount} ${proofAsset}** on **${S.label}** to \`${cp.spec.recipient}\` from SnowMoon Native Wallet \`${cp.wallet}\`. The transfer was checked against the official RPC and the exact on-chain transfer.`,
      "",
      "## Proof",
      "| Step | Chain | Transaction | Block | Agent |",
      "|---|---|---|---|---|",
      row("Delivery (USDC transfer)", cp.spec.src, cp.delivery),
      ...(cp.failover?.callbackTx ? [`| Reactive failover | Base Sepolia | ${cp.failover.callbackTx} | — | Reactive Network |`] : []),
      "",
      "## Checkpoints",
      ...cp.history.map((h) => `- ${h.at} · ${h.stage} · ${h.by}`),
    ].join("\n");
  }
  return [
    `# Cross-Chain USDC Execution · Task #${cp.taskId}`,
    "",
    "## Summary",
    `Delivered **${cp.spec.amount} USDC** to \`${cp.spec.recipient}\` on **${D.label}**, bridged from **${S.label}** with Circle CCTP V2 (fast transfer, max fee ${cp.quote.maxFee} USDC). Executed from SnowMoon Native Wallet \`${cp.wallet}\`; every transaction was re-checked on the chain's official RPC.`,
    "",
    "## Proof",
    "| Step | Chain | Transaction | Block | Agent |",
    "|---|---|---|---|---|",
    row("Burn (depositForBurn)", cp.spec.src, cp.burn),
    ...(cp.failover?.callbackTx ? [`| Reactive failover | Base Sepolia | ${cp.failover.callbackTx} | — | Reactive Network |`] : []),
    row("Mint (receiveMessage)", cp.spec.dst, cp.mint),
    row("Delivery (USDC transfer)", cp.spec.dst, cp.delivery),
    "",
    "## Attestation",
    `Circle Iris V2 message nonce \`${cp.attestation?.nonce ?? "—"}\`, ${cp.attestation?.signers.length ?? 0} signature(s) from enabled attesters (threshold ${cp.attestation?.threshold ?? "?"}).`,
    "",
    "## Checkpoints",
    ...cp.history.map((h) => `- ${h.at} · ${h.stage} · ${h.by}`),
  ].join("\n");
}
