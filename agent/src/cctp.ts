import { createHash } from "node:crypto";
import {
  erc20Abi, formatUnits, getAddress, isAddress, keccak256, parseEventLogs, parseUnits, recoverAddress,
  slice, hexToNumber, pad, size, type Address, type Hex,
} from "viem";
import {
  CCTP_CHAINS, CCTP_CHAIN_IDS, IRIS_API, MESSAGE_TRANSMITTER_V2, TOKEN_MESSENGER_V2, circleExecute, circleMissingEnv,
  circleTransferUsdc, circleWalletForTaskClient, ensureCircleWallet, findCircleWalletByAddress, getUserCircleWallet,
  resumeCircleTx, rpcClient, verifyOnRpc, withBackoff, type CctpChainId, type CircleTxResult,
} from "./circle.js";
import { kvGet, kvSet } from "./db.js";
import { generateGeminiText, loadGeminiConfig } from "./gemini.js";

export const CCTP_SPEC_TAG = "[snowmoon:cctp]";
export const FAST_FINALITY = 1000;
const MAX_USDC = Number(process.env.CCTP_MAX_USDC || 25);
const MIN_ETH_GAS = parseUnits(process.env.CCTP_MIN_ETH_GAS || "0.00005", 18);
const BURN_ADDRESSES = new Set([
  "0x0000000000000000000000000000000000000000", "0x000000000000000000000000000000000000dead",
  "0xdead000000000000000000000000000000000000", "0x0000000000000000000000000000000000000001",
  "0xffffffffffffffffffffffffffffffffffffffff",
]);
const DENYLIST = new Set((process.env.CCTP_DENYLIST || "").split(/[\s,]+/).filter(Boolean).map((a) => a.toLowerCase()));

export interface CctpSpec { src: CctpChainId; dst: CctpChainId; amount: string; recipient: Address }
export type CctpFields = { src?: string; dst?: string; amount?: string; recipient?: string };

export function encodeCctpSpec(s: CctpSpec): string {
  return `${CCTP_SPEC_TAG} ${JSON.stringify({ v: 1, ...s })}\nBridge ${s.amount} USDC ${CCTP_CHAINS[s.src].label} -> ${CCTP_CHAINS[s.dst].label} via CCTP V2, then send ${s.amount} USDC to ${s.recipient}`;
}

export function parseCctpSpec(raw: string): CctpSpec | null {
  if (!raw.startsWith(CCTP_SPEC_TAG)) return null;
  const m = /^\[snowmoon:cctp\]\s*(\{[^\n]*\})/.exec(raw);
  if (!m) return null;
  try {
    const j = JSON.parse(m[1]!) as Partial<CctpSpec>;
    if (!j.src || !j.dst || !CCTP_CHAINS[j.src] || !CCTP_CHAINS[j.dst] || !j.amount || !j.recipient || !isAddress(j.recipient)) return null;
    return { src: j.src, dst: j.dst, amount: j.amount, recipient: getAddress(j.recipient) };
  } catch { return null; }
}

// ---------- intent ----------
const CHAIN_WORDS: { re: RegExp; id: CctpChainId | "unsupported" }[] = [
  { re: /\bbase(?:[\s-]*sepolia)?\b/gi, id: "base-sepolia" },
  { re: /\buni(?:chain)?(?:[\s-]*sepolia)?\b/gi, id: "unichain-sepolia" },
  { re: /\b(?:arc(?:[\s-]*(?:testnet|chain|network))?|ethereum|eth\s+sepolia|sepolia\s+eth|arbitrum|optimism|op\s+sepolia|polygon|avalanche|avax|solana|linea|sonic|world\s*chain|sei|hyperevm|ink|plume|codex|monad)\b/gi, id: "unsupported" },
];

export function resolveChain(word: string | undefined): CctpChainId | "unsupported" | undefined {
  if (!word?.trim()) return undefined;
  if ((CCTP_CHAIN_IDS as string[]).includes(word)) return word as CctpChainId;
  for (const c of CHAIN_WORDS) { c.re.lastIndex = 0; if (c.re.test(word)) return c.id; }
  return "unsupported";
}

export function looksCrossChain(message: string): boolean {
  if (/github\.com\//i.test(message)) return false;
  const usdc = /\busdc\b/i.test(message);
  const verb = /\b(bridge|cctp|cross[\s-]?chain|send|transfer|move|pay|payout)\b/i.test(message);
  const chains = CHAIN_WORDS.filter((c) => c.id !== "unsupported").filter((c) => { c.re.lastIndex = 0; return c.re.test(message); }).length;
  return (/\b(bridge|cctp|cross[\s-]?chain)\b/i.test(message) && (usdc || chains > 0)) || (usdc && verb && chains >= 1);
}

interface Parsed { fields: CctpFields; ambiguous: string[] }

function deterministicParse(message: string): Parsed {
  const fields: CctpFields = {};
  const ambiguous: string[] = [];
  const hits: { at: number; id: CctpChainId | "unsupported"; word: string }[] = [];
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
  const amounts = [...message.matchAll(/(?:\$\s*)?(\d+(?:\.\d+)?)\s*(?:usdc|\$|dollars?)\b|\$\s*(\d+(?:\.\d+)?)/gi)].map((m) => m[1] ?? m[2]!);
  const distinct = [...new Set(amounts.map((a) => String(Number(a))))];
  if (distinct.length === 1) fields.amount = distinct[0];
  else if (distinct.length > 1) ambiguous.push(`amount (${distinct.join(" vs ")} USDC)`);
  const full = [...new Set([...message.matchAll(/\b0x[0-9a-fA-F]{40}\b/g)].map((m) => m[0]))];
  if (full.length === 1) fields.recipient = full[0];
  else if (full.length > 1) ambiguous.push("recipient (more than one address)");
  else if (/\b0x(?:[0-9a-fA-F]{1,39}\b|[0-9a-fA-F]*(?:\.{2,}|…)[0-9a-fA-F]*)/.test(message)) ambiguous.push("recipient (shortened address — paste the full 42-character 0x address)");
  return { fields, ambiguous };
}

async function llmParse(message: string): Promise<CctpFields | null> {
  const cfg = loadGeminiConfig(process.env);
  if (!cfg.apiKey) return null;
  try {
    const text = await generateGeminiText(cfg, [
      { role: "system", content: 'Extract a USDC cross-chain transfer request. Supported chains: "base-sepolia", "unichain-sepolia". Reply JSON only: {"src":string|null,"dst":string|null,"amount":string|null,"recipient":string|null}. Use null when the user did not state a value. Never invent addresses or amounts. If the user names another chain, return its name as written.' },
      { role: "user", content: message.slice(0, 4000) },
    ], 300, true);
    const j = JSON.parse(text.replace(/^```json\s*|```$/g, "")) as Record<string, unknown>;
    const out: CctpFields = {};
    for (const k of ["src", "dst", "amount", "recipient"] as const) if (typeof j[k] === "string" && (j[k] as string).trim()) out[k] = (j[k] as string).trim();
    return out;
  } catch { return null; }
}

/** Gemini reads the sentence; only values that literally appear in it (or resolve to a named chain) survive. */
export async function parseCctpIntent(message: string, overrides: CctpFields = {}): Promise<Parsed & { router: string }> {
  const det = deterministicParse(message);
  const llm = await llmParse(message);
  const fields: CctpFields = { ...det.fields };
  let router = "deterministic";
  if (llm) {
    router = `gemini ${loadGeminiConfig(process.env).model}`;
    const lower = message.toLowerCase();
    if (llm.amount && lower.includes(String(Number(llm.amount))) && !fields.amount && !det.ambiguous.some((a) => a.startsWith("amount"))) fields.amount = String(Number(llm.amount));
    if (llm.recipient && isAddress(llm.recipient, { strict: false }) && lower.includes(llm.recipient.toLowerCase()) && !fields.recipient) fields.recipient = llm.recipient;
    const ls = resolveChain(llm.src), ld = resolveChain(llm.dst);
    if (ls && ld && ls !== ld && ls !== "unsupported" && ld !== "unsupported") { fields.src = ls; fields.dst = ld; }
    else { if (!fields.src && ls) fields.src = ls === "unsupported" ? llm.src : ls; if (!fields.dst && ld) fields.dst = ld === "unsupported" ? llm.dst : ld; }
  }
  for (const k of ["src", "dst", "amount", "recipient"] as const) if (overrides[k]?.trim()) fields[k] = overrides[k]!.trim();
  const ambiguous = det.ambiguous.filter((a) => !(a.startsWith("amount") && overrides.amount) && !(a.startsWith("recipient") && overrides.recipient));
  return { fields, ambiguous, router };
}

// ---------- pre-flight ----------
export type CheckStatus = "pass" | "fail" | "warn" | "skip";
export interface PreflightCheck { id: string; label: string; status: CheckStatus; detail: string }
export interface Quote { feeBps: number; maxFee: string; burnAmount: string; finality: number; amountRaw: string; maxFeeRaw: string; burnRaw: string }
export interface Preflight { ok: boolean; missing: string[]; ambiguous: string[]; fields: CctpFields; spec: CctpSpec | null; checks: PreflightCheck[]; quote: Quote | null; wallet: Address | null; checkedAt: string }

export async function feeQuote(src: CctpChainId, dst: CctpChainId, amountRaw: bigint): Promise<Quote> {
  const r = await fetch(`${IRIS_API}/v2/burn/USDC/fees/${CCTP_CHAINS[src].domain}/${CCTP_CHAINS[dst].domain}`, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`Iris fee API ${r.status}`);
  const rows = (await r.json()) as { finalityThreshold: number; minimumFee: number }[];
  const fast = rows.find((x) => x.finalityThreshold === FAST_FINALITY) ?? rows[0];
  const bps = Number(fast?.minimumFee ?? 0);
  // Fee is charged on the burned amount; burn amount + headroom so the recipient still receives the exact amount.
  const milli = BigInt(Math.ceil(bps * 1000));
  const maxFee = milli === 0n ? 0n : (amountRaw * milli * 12n) / (10_000_000n * 10n) + 1n;
  const burn = amountRaw + maxFee;
  return { feeBps: bps, finality: fast?.finalityThreshold ?? FAST_FINALITY, amountRaw: amountRaw.toString(), maxFeeRaw: maxFee.toString(), burnRaw: burn.toString(), maxFee: formatUnits(maxFee, 6), burnAmount: formatUnits(burn, 6) };
}

const KNOWN_CONTRACTS = (id: CctpChainId) => new Set([CCTP_CHAINS[id].usdc.toLowerCase(), TOKEN_MESSENGER_V2.toLowerCase(), MESSAGE_TRANSMITTER_V2.toLowerCase()]);

export async function runPreflight(input: CctpFields, ambiguous: string[] = [], identity: { owner?: Address; client?: Address } = {}): Promise<Preflight> {
  const checks: PreflightCheck[] = [];
  const add = (id: string, label: string, status: CheckStatus, detail: string) => checks.push({ id, label, status, detail });
  const missing: string[] = [];
  const src = resolveChain(input.src), dst = resolveChain(input.dst);
  if (!input.src) missing.push("src");
  if (!input.dst) missing.push("dst");
  if (!input.amount) missing.push("amount");
  if (!input.recipient) missing.push("recipient");
  add("fields", "Source, destination, amount and recipient", missing.length || ambiguous.length ? "fail" : "pass",
    missing.length || ambiguous.length ? [missing.length ? `Missing: ${missing.join(", ")}` : "", ambiguous.length ? `Ambiguous: ${ambiguous.join("; ")}` : ""].filter(Boolean).join(". ") : "All four are stated.");

  const supported = src && dst && src !== "unsupported" && dst !== "unsupported";
  if (src || dst) {
    add("chains", "Chains supported by SnowMoon CCTP", !supported ? (src === "unsupported" || dst === "unsupported" ? "fail" : "skip") : src === dst ? "fail" : "pass",
      src === "unsupported" || dst === "unsupported" ? `Only Base Sepolia and Unichain Sepolia are enabled (got "${src === "unsupported" ? input.src : input.dst}").`
        : supported && src === dst ? "Source and destination are the same chain; nothing to bridge." : supported ? `${CCTP_CHAINS[src].label} (domain ${CCTP_CHAINS[src].domain}) -> ${CCTP_CHAINS[dst].label} (domain ${CCTP_CHAINS[dst].domain})` : "Waiting for both chains.");
  }

  let amountRaw: bigint | null = null;
  if (input.amount) {
    const ok = /^\d+(\.\d{1,6})?$/.test(input.amount) && Number(input.amount) > 0;
    if (ok) amountRaw = parseUnits(input.amount, 6);
    const over = ok && Number(input.amount) > MAX_USDC;
    add("amount", "Amount", !ok || over ? "fail" : "pass", !ok ? "Must be a positive USDC amount with at most 6 decimals." : over ? `Testnet tasks are capped at ${MAX_USDC} USDC.` : `${input.amount} USDC delivered exactly to the recipient.`);
  }

  let recipient: Address | null = null;
  if (input.recipient) {
    const r = input.recipient;
    const mixed = /[a-f]/.test(r) && /[A-F]/.test(r);
    if (!isAddress(r, { strict: false })) add("recipient", "Recipient address", "fail", "Not a valid 42-character EVM address.");
    else if (mixed && !isAddress(r, { strict: true })) add("recipient", "Recipient address", "fail", "EIP-55 checksum does not match — a character is probably mistyped.");
    else if (BURN_ADDRESSES.has(r.toLowerCase())) add("recipient", "Recipient address", "fail", "Zero / burn address: funds would be lost forever.");
    else if (DENYLIST.has(r.toLowerCase())) add("recipient", "Recipient address", "fail", "Address is on SnowMoon's blocked-address list.");
    else if (supported && KNOWN_CONTRACTS(dst).has(r.toLowerCase())) add("recipient", "Recipient address", "fail", "That is a USDC/CCTP system contract; tokens sent there are unrecoverable.");
    else { recipient = getAddress(r); add("recipient", "Recipient address", "pass", `${recipient}${mixed ? " · checksum valid" : " · normalised to EIP-55 checksum"}`); }
  }

  const spec: CctpSpec | null = supported && src !== dst && amountRaw && recipient && !ambiguous.length && checks.every((c) => c.status !== "fail")
    ? { src, dst, amount: formatUnits(amountRaw, 6), recipient } : null;

  let quote: Quote | null = null;
  let wallet: Address | null = null;
  if (supported && src !== dst) {
    const [srcTm, dstMt] = await Promise.all([
      rpcClient(src).getCode({ address: TOKEN_MESSENGER_V2 }).catch(() => undefined),
      rpcClient(dst).getCode({ address: MESSAGE_TRANSMITTER_V2 }).catch(() => undefined),
    ]);
    const live = !!srcTm && srcTm !== "0x" && !!dstMt && dstMt !== "0x";
    add("cctp", "CCTP V2 contracts live (official RPC)", live ? "pass" : "fail", live ? `TokenMessengerV2 on ${CCTP_CHAINS[src].label} and MessageTransmitterV2 on ${CCTP_CHAINS[dst].label} have bytecode.` : "Could not confirm CCTP V2 bytecode via the official RPCs.");
    if (recipient) {
      const code = await rpcClient(dst).getCode({ address: recipient }).catch(() => "error" as const);
      if (code === "error") add("bytecode", "Recipient bytecode", "fail", `Could not read ${CCTP_CHAINS[dst].label} RPC; refusing to guess.`);
      else if (!code || code === "0x") add("bytecode", "Recipient bytecode", "pass", `No contract code on ${CCTP_CHAINS[dst].label}: plain wallet (EOA). No malicious flags on SnowMoon's blocked list.`);
      else if (code.startsWith("0xef0100")) add("bytecode", "Recipient bytecode", "warn", `EIP-7702 delegated wallet (delegate ${"0x" + code.slice(8, 48)}). Allowed; double-check you control it.`);
      else add("bytecode", "Recipient bytecode", "fail", `Recipient is a smart contract on ${CCTP_CHAINS[dst].label} (${(code.length - 2) / 2} bytes). SnowMoon only pays plain wallets so USDC can't get stuck.`);
    }
    if (amountRaw) quote = await feeQuote(src, dst, amountRaw).then((q) => { add("fee", "CCTP V2 fast-transfer fee (Circle Iris API)", "pass", `${q.feeBps} bps -> max fee ${q.maxFee} USDC; agent burns ${q.burnAmount} USDC so the recipient gets exactly ${input.amount}.`); return q; })
      .catch((e) => { add("fee", "CCTP V2 fee quote", "fail", `Iris fee API unavailable: ${String(e instanceof Error ? e.message : e).slice(0, 120)}`); return null; });

    const missingEnv = circleMissingEnv();
    if (missingEnv.length) add("wallet", "Circle developer-controlled EOA wallet", "fail", `Agent is missing ${missingEnv.join(", ")}.`);
    else {
      try {
        const w = identity.owner
          ? await getUserCircleWallet(identity.owner)
          : identity.client
            ? await findCircleWalletByAddress(identity.client) ?? await ensureCircleWallet()
            : await ensureCircleWallet();
        if (!w && identity.owner) {
          add("wallet", "Circle developer-controlled EOA wallet", "fail", "Set up your Circle Agent Wallet before locking a cross-chain task.");
        } else if (!w) {
          throw new Error("Circle wallet could not be resolved");
        } else {
          wallet = w.address;
          add("wallet", "Circle developer-controlled EOA wallet", w.ids[src] && w.ids[dst] ? "pass" : "fail", `${w.address} on ${CCTP_CHAINS[src].label} and ${CCTP_CHAINS[dst].label}`);
          const s = CCTP_CHAINS[src], d = CCTP_CHAINS[dst];
          const [sUsdc, sGas, dGas] = await Promise.all([
            rpcClient(src).readContract({ address: s.usdc, abi: erc20Abi, functionName: "balanceOf", args: [w.address] }),
            rpcClient(src).getBalance({ address: w.address }),
            rpcClient(dst).getBalance({ address: w.address }),
          ]);
        const need = quote ? BigInt(quote.burnRaw) : amountRaw ?? 0n;
        add("src-usdc", `USDC on ${s.label} (official RPC)`, sUsdc >= need ? "pass" : "fail", `Has ${formatUnits(sUsdc, 6)} USDC, needs ${formatUnits(need, 6)}.`);
        add("src-gas", `Gas on ${s.label}`, sGas >= MIN_ETH_GAS ? "pass" : "fail", `Has ${formatUnits(sGas, 18)} ETH, needs ≥ ${formatUnits(MIN_ETH_GAS, 18)} for approve + burn.`);
        add("dst-gas", `Gas on ${d.label}`, dGas >= MIN_ETH_GAS ? "pass" : "fail", `Has ${formatUnits(dGas, 18)} ETH, needs ≥ ${formatUnits(MIN_ETH_GAS, 18)} for mint + payout.`);
        }
      } catch (e) {
        add("wallet", "Circle developer-controlled EOA wallet", "fail", `Circle API error: ${String(e instanceof Error ? e.message : e).slice(0, 160)}`);
      }
    }
  }
  const ok = !!spec && !missing.length && !ambiguous.length && checks.every((c) => c.status !== "fail");
  return { ok, missing, ambiguous, fields: { ...input, ...(src && src !== "unsupported" ? { src } : {}), ...(dst && dst !== "unsupported" ? { dst } : {}), ...(recipient ? { recipient } : {}) }, spec: ok ? spec : null, checks, quote, wallet, checkedAt: new Date().toISOString() };
}

// ---------- execution with durable checkpoints ----------
export type CctpStage = "PREFLIGHT_OK" | "ESCROW_LOCKED" | "BURN_VERIFIED" | "ATTESTATION_READY" | "MINT_VERIFIED" | "DELIVERY_VERIFIED";
const LEGACY_STAGE: Record<string, CctpStage> = { NEW: "ESCROW_LOCKED", BURN_SUBMITTED: "BURN_VERIFIED", MINT_SUBMITTED: "MINT_VERIFIED", TRANSFER_DELIVERED: "DELIVERY_VERIFIED" };
/** Checkpoints written before the stage rename keep working. */
export function normalizeCheckpoint<T extends { stage: string; history: { stage: string }[] } | null>(cp: T): T {
  if (!cp) return cp;
  cp.stage = LEGACY_STAGE[cp.stage] ?? cp.stage;
  for (const h of cp.history) h.stage = LEGACY_STAGE[h.stage] ?? h.stage;
  return cp;
}
export interface TxStep { circleId?: string; tx?: Hex; block?: string; verified?: boolean; by?: string; at?: string; note?: string }
export interface Checkpoint {
  v: 1; taskId: string; spec: CctpSpec; stage: CctpStage; wallet: Address; quote: Quote;
  approve?: TxStep; burn?: TxStep; attestation?: { message: Hex; attestation: Hex; nonce: Hex; signers: Address[]; threshold: number | null; at: string; by: string };
  mint?: TxStep; delivery?: TxStep; failover?: { reactiveTx?: string; callbackTx?: string; at: string };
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
export async function noteFailover(id: string, f: { reactiveTx?: string; callbackTx?: string }) {
  const cp = await loadCheckpoint(id);
  if (!cp || cp.failover?.callbackTx) return;
  cp.failover = { ...f, at: new Date().toISOString() };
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

const messageTransmitterAbi = [
  { type: "function", name: "usedNonces", stateMutability: "view", inputs: [{ name: "", type: "bytes32" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "isEnabledAttester", stateMutability: "view", inputs: [{ name: "", type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "receiveMessage", stateMutability: "nonpayable", inputs: [{ name: "message", type: "bytes" }, { name: "attestation", type: "bytes" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "signatureThreshold", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
] as const;

const b32 = (a: Address) => pad(a, { size: 32 }) as Hex;
const explorerTx = (chain: CctpChainId, tx: string) => `${CCTP_CHAINS[chain].explorer}/tx/${tx}`;

export async function runCctp(ctx: RunCtx): Promise<{ markdown: string; sha256: string; checkpoint: Checkpoint }> {
  const id = ctx.taskId.toString();
  const { spec } = ctx;
  const S = CCTP_CHAINS[spec.src], D = CCTP_CHAINS[spec.dst];
  const by = ctx.agentLabel;
  const guard = () => { if (ctx.signal.aborted || !ctx.active()) throw new AgentHalted(); };
  const key = (step: string) => `snowmoon:${ns}:${id}:${step}`;
  const tag = `#${id}`;
  const wallet = ctx.client ? await circleWalletForTaskClient(ctx.client) : await ensureCircleWallet();

  let cp = await loadCheckpoint(id);
  if (cp) {
    ctx.push("info", `${tag} CCTP checkpoint loaded: ${cp.stage}${cp.burn?.tx ? ` (burn ${cp.burn.tx.slice(0, 10)}… verified=${!!cp.burn.verified})` : ""} -> ${by} resumes from here, nothing is redone`);
  } else {
    ctx.push("info", `${tag} Pre-flight re-check before any funds move (official RPCs + Circle API)…`);
    const pf = await runPreflight({ src: spec.src, dst: spec.dst, amount: spec.amount, recipient: spec.recipient }, [], ctx.client ? { client: ctx.client } : {});
    if (!pf.ok || !pf.quote || !pf.wallet) throw new PreflightBlocked(pf);
    ctx.push("ok", `${tag} Pre-flight passed: ${pf.checks.filter((c) => c.status === "pass").length}/${pf.checks.length} checks · burn ${pf.quote.burnAmount} USDC (max fee ${pf.quote.maxFee}) from Circle EOA ${pf.wallet}`);
    cp = { v: 1, taskId: id, spec, stage: "PREFLIGHT_OK", wallet: pf.wallet, quote: pf.quote, history: [{ stage: "PREFLIGHT_OK", at: new Date().toISOString(), by }], explorers: { src: S.explorer, dst: D.explorer } };
    await save(cp);
    const lock = await ctx.verifyEscrowLock?.();
    cp.stage = "ESCROW_LOCKED"; cp.history.push({ stage: "ESCROW_LOCKED", at: new Date().toISOString(), by });
    await save(cp);
    if (lock) ctx.push("ok", `${tag} Escrow lock verified on Base Sepolia official RPC: ${lock} -> checkpoint ESCROW_LOCKED`);
  }
  const mark = async (stage: CctpStage) => { cp!.stage = stage; cp!.history.push({ stage, at: new Date().toISOString(), by }); await save(cp!); };
  const burnRaw = BigInt(cp.quote.burnRaw);

  // 1. approve + burn on source
  if (!cp.burn?.tx) {
    guard();
    const allowance = await rpcClient(spec.src).readContract({ address: S.usdc, abi: erc20Abi, functionName: "allowance", args: [cp.wallet, TOKEN_MESSENGER_V2] });
    if (allowance < burnRaw) {
      ctx.push("info", `${tag} Approving TokenMessengerV2 to burn ${cp.quote.burnAmount} USDC on ${S.label} (Circle EOA, no wallet popup)…`);
      const a = cp.approve?.circleId && !cp.approve.tx ? await resumeCircleTx(cp.approve.circleId, ctx.signal)
        : await circleExecute(spec.src, key("approve"), S.usdc, "approve(address,uint256)", [TOKEN_MESSENGER_V2, burnRaw.toString()], ctx.signal, (cid) => { cp!.approve = { circleId: cid, by }; void save(cp!); }, wallet);
      const v = await verifyOnRpc(spec.src, a.txHash);
      if (!v.ok) throw new Error(`approve ${a.txHash} reverted on ${S.label}`);
      cp.approve = { circleId: a.circleId, tx: a.txHash, block: v.block, verified: true, by, at: new Date().toISOString() };
      await save(cp);
      ctx.push("ok", `${tag} Approve confirmed on ${S.label} (tx: ${a.txHash})`);
    }
    guard();
    ctx.push("info", `${tag} Burning ${cp.quote.burnAmount} USDC on ${S.label} via CCTP V2 depositForBurn -> ${D.label} (domain ${D.domain}, fast finality ${cp.quote.finality})…`);
    const params = [burnRaw.toString(), D.domain, b32(cp.wallet), S.usdc, b32("0x0000000000000000000000000000000000000000"), cp.quote.maxFeeRaw, cp.quote.finality];
    const r: CircleTxResult = cp.burn?.circleId ? await resumeCircleTx(cp.burn.circleId, ctx.signal)
      : await circleExecute(spec.src, key("burn"), TOKEN_MESSENGER_V2, "depositForBurn(uint256,uint32,bytes32,address,bytes32,uint256,uint32)", params, ctx.signal, (cid) => { cp!.burn = { circleId: cid, by }; void save(cp!); }, wallet);
    cp.burn = { ...cp.burn, circleId: r.circleId, tx: r.txHash, by, at: new Date().toISOString() };
    await save(cp);
    ctx.push("ok", `${tag} Burn Tx on ${S.label}: ${r.txHash} (${explorerTx(spec.src, r.txHash)})`);
  }
  if (!cp.burn.verified) {
    const v = await verifyOnRpc(spec.src, cp.burn.tx!);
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
      wait = Math.min(!res || res.status === 429 || res.status >= 500 ? 20_000 : 8_000, Math.round(wait * 1.6));
    }
    const message = msg.message!, attestation = msg.attestation!;
    // CCTP V2 message: version|srcDomain|dstDomain|nonce(32)|sender|recipient|destinationCaller|minFinality|finalityExecuted|body
    const srcDomain = hexToNumber(slice(message, 4, 8)), dstDomain = hexToNumber(slice(message, 8, 12));
    const nonce = slice(message, 12, 44);
    const body = slice(message, 148);
    const burnToken = getAddress(slice(body, 16, 36)), mintRecipient = getAddress(slice(body, 48, 68)), amount = BigInt(slice(body, 68, 100));
    const problems = [
      srcDomain !== S.domain && `source domain ${srcDomain}`, dstDomain !== D.domain && `destination domain ${dstDomain}`,
      burnToken.toLowerCase() !== S.usdc.toLowerCase() && `burn token ${burnToken}`, mintRecipient.toLowerCase() !== cp.wallet.toLowerCase() && `mint recipient ${mintRecipient}`,
      amount !== burnRaw && `amount ${amount}`,
    ].filter(Boolean);
    if (problems.length) throw new Error(`attestation message does not match the burn: ${problems.join(", ")}`);
    const digest = keccak256(message);
    const sigs = Array.from({ length: Math.floor(size(attestation) / 65) }, (_, i) => slice(attestation, i * 65, i * 65 + 65));
    const signers = await Promise.all(sigs.map((s) => recoverAddress({ hash: digest, signature: s })));
    const pc = rpcClient(spec.dst);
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
      const used = await rpcClient(spec.dst).readContract({ address: MESSAGE_TRANSMITTER_V2, abi: messageTransmitterAbi, functionName: "usedNonces", args: [cp.attestation.nonce] });
      if (used !== 0n && !cp.mint?.circleId) {
        cp.mint = { verified: true, by, at: new Date().toISOString(), note: "nonce already used on destination (minted earlier); skipping duplicate receiveMessage" };
        await mark("MINT_VERIFIED");
        ctx.push("warn", `${tag} CCTP nonce already used on ${D.label}: mint happened earlier, not repeating it`);
      } else {
        if (!cp.mint?.circleId) {
          const att = cp.attestation;
          try {
            const gas = await withBackoff(() => rpcClient(spec.dst).estimateContractGas({ address: MESSAGE_TRANSMITTER_V2, abi: messageTransmitterAbi, functionName: "receiveMessage", args: [att.message, att.attestation], account: cp!.wallet }), 4,
              (n, e) => ctx.push("warn", `${tag} receiveMessage gas estimate failed on ${D.label} (try ${n}): ${String((e as Error).message ?? e).split("\n")[0]!.slice(0, 120)} — retrying with backoff / fallback RPC`));
            ctx.push("ok", `${tag} receiveMessage simulated on ${D.label} RPC: ${gas.toString()} gas, will not revert`);
          } catch (e) {
            await ctx.explain?.(`receiveMessage simulation on ${D.label}`, e);
            throw e;
          }
        }
        guard();
        ctx.push("info", `${tag} Minting on ${D.label}: MessageTransmitterV2.receiveMessage (Circle EOA, no wallet popup)…`);
        const r = cp.mint?.circleId ? await resumeCircleTx(cp.mint.circleId, ctx.signal)
          : await circleExecute(spec.dst, key("mint"), MESSAGE_TRANSMITTER_V2, "receiveMessage(bytes,bytes)", [cp.attestation.message, cp.attestation.attestation], ctx.signal, (cid) => { cp!.mint = { circleId: cid, by }; void save(cp!); }, wallet);
        cp.mint = { ...cp.mint, circleId: r.circleId, tx: r.txHash, by, at: new Date().toISOString() };
        await save(cp);
        ctx.push("ok", `${tag} Mint Tx on ${D.label}: ${r.txHash} (${explorerTx(spec.dst, r.txHash)})`);
      }
    }
    if (cp.mint.tx && !cp.mint.verified) {
      const v = await verifyOnRpc(spec.dst, cp.mint.tx);
      if (!v.ok) throw new Error(`mint ${cp.mint.tx} has status 0 on ${D.label}`);
      cp.mint.verified = true; cp.mint.block = v.block; await mark("MINT_VERIFIED");
      ctx.push("ok", `${tag} Mint verified on ${D.label} official RPC: status 1, block ${v.block} -> checkpoint MINT_VERIFIED`);
    }
  }
  guard();

  // 4. exact payout to recipient
  if (!cp.delivery?.verified) {
    if (!cp.delivery?.tx) {
      const bal = await rpcClient(spec.dst).readContract({ address: D.usdc, abi: erc20Abi, functionName: "balanceOf", args: [cp.wallet] });
      const amountRaw = BigInt(cp.quote.amountRaw);
      if (bal < amountRaw && !cp.delivery?.circleId) throw new Error(`Circle EOA holds ${formatUnits(bal, 6)} USDC on ${D.label}, below the ${spec.amount} payout`);
      ctx.push("info", `${tag} Sending exactly ${spec.amount} USDC to ${spec.recipient} on ${D.label}…`);
      const r = cp.delivery?.circleId ? await resumeCircleTx(cp.delivery.circleId, ctx.signal)
        : await circleTransferUsdc(spec.dst, key("deliver"), spec.recipient, spec.amount, ctx.signal, (cid) => { cp!.delivery = { circleId: cid, by }; void save(cp!); }, wallet);
      cp.delivery = { ...cp.delivery, circleId: r.circleId, tx: r.txHash, by, at: new Date().toISOString() };
      await save(cp);
      ctx.push("ok", `${tag} Delivery Tx on ${D.label}: ${r.txHash} (${explorerTx(spec.dst, r.txHash)})`);
    }
    const receipt = await rpcClient(spec.dst).waitForTransactionReceipt({ hash: cp.delivery.tx!, timeout: 120_000 });
    const paid = parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: receipt.logs })
      .some((l) => l.address.toLowerCase() === D.usdc.toLowerCase() && l.args.to.toLowerCase() === spec.recipient.toLowerCase() && l.args.value === BigInt(cp!.quote.amountRaw));
    if (receipt.status !== "success" || !paid) throw new Error(`delivery ${cp.delivery.tx} not confirmed as ${spec.amount} USDC to ${spec.recipient}`);
    cp.delivery.verified = true; cp.delivery.block = receipt.blockNumber.toString();
    await mark("DELIVERY_VERIFIED");
    ctx.push("ok", `${tag} Delivery verified on ${D.label} official RPC: status 1, USDC Transfer of exactly ${spec.amount} to ${spec.recipient} -> checkpoint DELIVERY_VERIFIED`);
  }

  const markdown = proofReport(cp);
  return { markdown, sha256: createHash("sha256").update(markdown).digest("hex"), checkpoint: cp };
}

function proofReport(cp: Checkpoint): string {
  const S = CCTP_CHAINS[cp.spec.src], D = CCTP_CHAINS[cp.spec.dst];
  const row = (name: string, chain: CctpChainId, s?: TxStep) => `| ${name} | ${CCTP_CHAINS[chain].label} | ${s?.tx ? `[${s.tx}](${explorerTx(chain, s.tx)})` : s?.note ?? "—"} | ${s?.block ?? "—"} | ${s?.by ?? "—"} |`;
  return [
    `# Cross-Chain USDC Execution · Task #${cp.taskId}`,
    "",
    "## Summary",
    `Delivered **${cp.spec.amount} USDC** to \`${cp.spec.recipient}\` on **${D.label}**, bridged from **${S.label}** with Circle CCTP V2 (fast transfer, max fee ${cp.quote.maxFee} USDC). Executed from Circle developer-controlled EOA \`${cp.wallet}\`; every transaction was re-checked on the chain's official RPC.`,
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
