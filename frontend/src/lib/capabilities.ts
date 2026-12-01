export const CAPABILITIES = [
  { id: "security-audit", label: "Security Audit", icon: "shield", hint: "Paste Solidity / Rust / TS code, attach a file, or link a GitHub repo to audit…", chip: "Audit the SnowVault sample contract" },
  { id: "analysis", label: "Analysis", icon: "chart", hint: "Describe what to analyse: metrics, logs, a system, or a document…", chip: "Analyse the failover risks of a single-agent escrow" },
  { id: "research", label: "Research", icon: "search", hint: "Ask a research question or paste docs / URLs to investigate…", chip: "Research Reactive Network cron vs event wake-ups" },
  { id: "code-review", label: "Code Review", icon: "code", hint: "Paste code or link a GitHub file / PR to review…", chip: "Review a TypeScript worker for race conditions" },
  { id: "summarization", label: "Summarization", icon: "text", hint: "Paste an article, spec or transcript to summarise…", chip: "Summarize the ERC-4626 vault standard" },
  { id: "data-extraction", label: "Data Extraction", icon: "table", hint: "Paste text, JSON or a page URL and say which fields to extract…", chip: "Extract token fields from a JSON payload" },
] as const;

export type CapabilityId = (typeof CAPABILITIES)[number]["id"];
export const capabilityById = (id: string) => CAPABILITIES.find((c) => c.id === id) ?? CAPABILITIES[0];

export interface AttachedFile { name: string; content: string; size: number }

export const MAX_SPEC_CHARS = 24_000;

/** On-chain spec: capability header, client instructions, then SnowMoon-style attached file blocks. */
export function encodeSpec(capability: CapabilityId, text: string, files: AttachedFile[]): string {
  const cap = capabilityById(capability);
  let base = text.trim();
  if (!base && files.length) base = `Perform a ${cap.label.toLowerCase()} of the attached file${files.length > 1 ? "s" : ""} (${files.map((f) => f.name).join(", ")}).`;
  const blocks = files.map((f) => `--- ATTACHED CODE FILE: ${f.name} ---\n\`\`\`${(f.name.split(".").pop() || "txt").toLowerCase()}\n${f.content}\n\`\`\``);
  return [`[snowmoon:capability=${capability}]`, base, ...blocks].filter(Boolean).join("\n\n");
}

export const CCTP_TAG = "[snowmoon:cctp]";
export const isCctpSpec = (spec: string) => spec.startsWith(CCTP_TAG);
export type TransferMode = "DIRECT_TRANSFER" | "CROSS_CHAIN_BRIDGE";
export interface TransferSpec { mode: TransferMode; src: string; dst: string; amount: string; recipient: string; asset?: "USDC" | "ETH" | "LREACT" }

/** Mirrors the agent's automation-rule detection so the UI labels these prompts as Automation Rule, never as transfers. */
export function automationPromptIntent(message: string): boolean {
  const m = message.toLowerCase();
  const hasTriggerWord = /\b(when|whenever|every time|each time|once|if|automatically)\b/.test(m) || /auto[- ]?sweep/.test(m);
  const hasCondition = /\b(usdc|balance|deposit|arrives?|lands?|receives?|passes|reaches|crosses|hits?|exceeds?|above|over|income|incoming|excess|threshold)\b/.test(m);
  const hasAction = /\b(bridge|send|transfer|move|forward|pay|sweep)\b/.test(m);
  const splitRule = /\bsplit\b/.test(m) && /\b(deposit|incoming)\b/.test(m) && /%/.test(m);
  return (hasTriggerWord && hasCondition && hasAction) || splitRule;
}

export function transferPromptMode(message: string): TransferMode | null {
  if (/github\.com\//i.test(message)) return null;
  if (automationPromptIntent(message)) return null;
  const usdc = /\busdc\b/i.test(message);
  const bridge = /\b(bridge|cctp|cross[\s-]?chain)\b/i.test(message);
  const verb = /\b(bridge|cctp|cross[\s-]?chain|send|transfer|move|pay|payout)\b/i.test(message);
  const direct = /\b(send|transfer|pay)\b/i.test(message);
  const chains = [/\bbase(?:[\s-]*sepolia)?\b/i, /\buni(?:chain)?(?:[\s-]*sepolia)?\b/i]
    .filter((re) => re.test(message)).length;
  const looksTransfer = (bridge && (usdc || chains > 0)) || (usdc && verb && chains >= 1) || (usdc && direct);
  if (!looksTransfer) return null;
  return bridge || chains >= 2 ? "CROSS_CHAIN_BRIDGE" : "DIRECT_TRANSFER";
}

export function parseTransferSpec(spec: string): TransferSpec | null {
  if (!isCctpSpec(spec)) return null;
  try {
    const value = JSON.parse(spec.slice(CCTP_TAG.length).trim().split("\n")[0]!) as Partial<TransferSpec>;
    if (typeof value.src !== "string" || typeof value.dst !== "string" || typeof value.amount !== "string" || typeof value.recipient !== "string") return null;
    const mode = value.mode === "DIRECT_TRANSFER" || value.mode === "CROSS_CHAIN_BRIDGE"
      ? value.mode
      : value.src === value.dst ? "DIRECT_TRANSFER" : "CROSS_CHAIN_BRIDGE";
    return { mode, src: value.src, dst: value.dst, amount: value.amount, recipient: value.recipient, ...(value.asset === "ETH" || value.asset === "LREACT" ? { asset: value.asset } : {}) };
  } catch {
    return null;
  }
}

const shortHex = (t: string) => t.replace(/0x[0-9a-fA-F]{40}/g, (m) => `${m.slice(0, 6)}...${m.slice(-4)}`);

/** The human-readable instruction line of a cctp spec (line 2), with no `[snowmoon:cctp]` JSON metadata. */
export function cctpInstruction(spec: string): string {
  if (!isCctpSpec(spec)) return spec;
  return spec.split("\n").slice(1).join("\n").trim() || "USDC transfer";
}

export function describeSpec(spec: string): { capability: CapabilityId; title: string; cctp?: boolean } {
  if (isCctpSpec(spec)) return { capability: "analysis", title: shortHex(cctpInstruction(spec).split("\n")[0] ?? "USDC transfer").slice(0, 90), cctp: true };
  const m = /^\[snowmoon:capability=([a-z-]+)\]\s*/.exec(spec);
  const capability = (m ? capabilityById(m[1]!).id : "security-audit") as CapabilityId;
  const body = m ? spec.slice(m[0].length) : spec;
  const file = /--- ATTACHED CODE FILE: (.+?) ---/.exec(body)?.[1];
  const contract = /\b(?:contract|library)\s+(\w+)/.exec(body)?.[1];
  const firstLine = body.split("\n").find((l) => l.trim() && !l.startsWith("---"))?.trim() ?? "";
  const title = /^(\/\/|pragma|import)/.test(firstLine) ? contract ?? file ?? "Pasted code" : firstLine.slice(0, 60) || file || contract || "Untitled task";
  return { capability, title };
}
