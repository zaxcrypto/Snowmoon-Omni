/**
 * SnowMoon Omni Remote MCP Server.
 * Exposes Streamable HTTP at POST /mcp for ChatGPT, Claude, Gemini and Cursor.
 * Every request requires `Authorization: Bearer sm_mcp_…` — a per-user key generated in the
 * web app, hashed (SHA-256) and bound to the user's SnowMoon Native Wallet. Financial tools are
 * two-step: `prepare_financial_task` issues a 2-minute single-use confirmationToken; only
 * `execute_financial_task` spends funds. A mid-task client disconnect behaves like the web
 * app's Stop button: Primary heartbeats halt and the Reactive watchdog fails over to Backup.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type express from "express";
import { formatUnits, getAddress, isAddress, parseUnits, zeroAddress, type Address } from "viem";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { ServerNotification } from "@modelcontextprotocol/sdk/types.js";
import { kvGet, kvKeys, kvSet, kvSetIfAbsent } from "./db.js";
import { CCTP_CHAINS, CCTP_CHAIN_IDS, chainBalance, type CctpChainId } from "./circle.js";
import { NATIVE_CHAINS, nativeGasBalance } from "./nativeexec.js";
import { getUserNativeWallet, type NativeWallet } from "./nativewallet.js";
import { encodeCctpSpec, chainLabel, loadCheckpoint, parseCctpSpec, runPreflight, type CctpFields, type ChainId, type Preflight } from "./cctp.js";
import { loadRecovery } from "./airecovery.js";
import { verifyProofHashes } from "./txverify.js";
import { loopLatency } from "./latency.js";
import { describeHealth, rcHealth, type RnkNetwork } from "./reactiveMcp.js";
import { TaskStatus } from "./chainClient.js";

const sha256Hex = (v: string) => createHash("sha256").update(v).digest("hex");
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const TOKEN_RE = /^Bearer (sm_mcp_[0-9a-f]{48})$/;
const CONFIRM_TTL_MS = 120_000;
const RATE_LIMIT_PER_MIN = 120;
const MCP_WATCHDOG_USDC = "0.01";
const MCP_TIMERS = { heartbeat: 30, execution: 1800, review: 15 };

export interface McpJob { taskId: bigint; role: string; phase: string }

export interface McpDeps {
  enabled: boolean;
  rcNet: RnkNetwork;
  publicUrl: string;
  networkLabel: string;
  agents: { primary: Address; backup: Address };
  chain: { getTask: (id: bigint) => Promise<{ status: number; client: Address } | null>; escrow: Address };
  push: (level: "info" | "ok" | "warn" | "alert" | "reactive", text: string) => void;
  jobs: Map<string, McpJob>;
  killPrimary: () => void;
  stoppedByUser: Set<string>;
  proofFor?: (id: bigint) => { loops: { kind: string; originTx?: string; reactiveTx?: string; callbackTx?: string }[] };
  sessionOwner: (req: express.Request) => Promise<Address | null>;
  userWalletResponse: (owner: Address) => Promise<unknown>;
  notifyNote?: (owner: Address) => Promise<string>;
  testTelegram?: (owner: Address) => Promise<string>;
  rules?: {
    create: (owner: Address, params: Record<string, unknown>) => Promise<{ ok: true; rule: Record<string, unknown> } | { ok: false; error: string }>;
    list: (owner: Address) => Promise<Record<string, unknown>[]>;
    toggle: (id: string, owner: Address, paused: boolean) => Promise<{ ok: boolean; error?: string }>;
    remove: (id: string, owner: Address) => Promise<{ ok: boolean; error?: string }>;
  };
  circleLockTask: (
    owner: Address,
    wallet: NativeWallet,
    params: Record<string, unknown>,
    lockId: string,
  ) => Promise<
    | { ok: true; taskId: string; txs: { approve: string; create: string }; duplicate?: boolean }
    | { ok: false; status: number; body: Record<string, unknown> }
  >;
}

/* ---------------------------------- keys ---------------------------------- */

export interface McpKeyRecord {
  owner: string;
  id: string;
  label: string;
  perTxUsdc: string;
  dailyUsdc: string;
  createdAt: string;
  lastUsedAt?: string;
}

async function keysOf(owner: Address): Promise<McpKeyRecord[]> {
  const raw = await kvGet(`mcp:keys:${owner.toLowerCase()}`).catch(() => null);
  if (!raw) return [];
  try { return JSON.parse(raw) as McpKeyRecord[]; } catch { return []; }
}

async function saveKeys(owner: Address, keys: McpKeyRecord[]) {
  await kvSet(`mcp:keys:${owner.toLowerCase()}`, JSON.stringify(keys));
}

async function lookupKey(token: string): Promise<McpKeyRecord | null> {
  const raw = await kvGet(`mcp:key:${sha256Hex(token)}`).catch(() => null);
  if (!raw) return null;
  try {
    const rec = JSON.parse(raw) as McpKeyRecord & { revoked?: boolean };
    if (rec.revoked || typeof rec.owner !== "string" || !rec.owner) return null;
    if (rec.lastUsedAt === undefined || Date.now() - Date.parse(rec.lastUsedAt) > 60_000) {
      rec.lastUsedAt = new Date().toISOString();
      await kvSet(`mcp:key:${sha256Hex(token)}`, JSON.stringify(rec)).catch(() => {});
    }
    return rec;
  } catch { return null; }
}

/** 120 requests/minute per key, persisted so it survives restarts. */
async function rateLimit(token: string): Promise<boolean> {
  const k = `mcp:rl:${sha256Hex(token)}`;
  const minute = Math.floor(Date.now() / 60_000);
  const raw = await kvGet(k).catch(() => null);
  let n = 1;
  if (raw) {
    try { const rec = JSON.parse(raw) as { minute: number; n: number }; n = rec.minute === minute ? rec.n + 1 : 1; } catch { n = 1; }
  }
  await kvSet(k, JSON.stringify({ minute, n })).catch(() => {});
  return n <= RATE_LIMIT_PER_MIN;
}

function parseCap(value: unknown, fallback: string, max: string): string | null {
  const s = typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
  const usdc = s ? parseFloat(s) : parseFloat(fallback);
  if (!Number.isFinite(usdc) || usdc <= 0 || usdc > parseFloat(max)) return null;
  return String(usdc);
}

/** Session-auth'd key management endpoints for the web app. */
export function registerMcpKeyRoutes(app: express.Express, deps: McpDeps) {
  const auth = async (req: express.Request, res: express.Response): Promise<Address | null> => {
    if (!deps.enabled) { res.status(404).json({ error: "MCP server is testnet-only" }); return null; }
    const owner = await deps.sessionOwner(req);
    if (!owner) { res.status(401).json({ error: "sign in first", code: "SESSION_REQUIRED" }); return null; }
    return owner;
  };
  app.get("/mcp/keys", async (req, res) => {
    const owner = await auth(req, res);
    if (!owner) return;
    const keys = await keysOf(owner);
    res.json({ endpoint: `${deps.publicUrl}/mcp`, keys: keys.map(({ id, label, perTxUsdc, dailyUsdc, createdAt, lastUsedAt }) => ({ id, label, perTxUsdc, dailyUsdc, createdAt, lastUsedAt })) });
  });
  app.post("/mcp/keys", async (req, res) => {
    const owner = await auth(req, res);
    if (!owner) return;
    const body = (req.body ?? {}) as { label?: unknown; perTxUsdc?: unknown; dailyUsdc?: unknown };
    const perTx = parseCap(body.perTxUsdc, "5", "100");
    const daily = parseCap(body.dailyUsdc, "20", "1000");
    if (!perTx || !daily) { res.status(400).json({ error: "perTxUsdc (0-100) and dailyUsdc (0-1000) must be positive numbers" }); return; }
    if (parseFloat(perTx) > parseFloat(daily)) { res.status(400).json({ error: "perTxUsdc cannot exceed dailyUsdc" }); return; }
    const keys = await keysOf(owner);
    if (keys.length >= 5) { res.status(409).json({ error: "at most 5 MCP keys per wallet — revoke one first" }); return; }
    const token = `sm_mcp_${randomBytes(24).toString("hex")}`;
    const rec: McpKeyRecord = {
      owner: owner.toLowerCase(), id: sha256Hex(token).slice(0, 8),
      label: typeof body.label === "string" ? body.label.trim().slice(0, 40) : "",
      perTxUsdc: perTx, dailyUsdc: daily, createdAt: new Date().toISOString(),
    };
    await kvSet(`mcp:key:${sha256Hex(token)}`, JSON.stringify(rec));
    await saveKeys(owner, [...keys, rec]);
    res.json({ token, key: { id: rec.id, label: rec.label, perTxUsdc: rec.perTxUsdc, dailyUsdc: rec.dailyUsdc, createdAt: rec.createdAt }, endpoint: `${deps.publicUrl}/mcp` });
  });
  app.post("/mcp/keys/revoke", async (req, res) => {
    const owner = await auth(req, res);
    if (!owner) return;
    const id = typeof (req.body ?? {}).id === "string" ? String((req.body as { id?: unknown }).id) : "";
    const keys = await keysOf(owner);
    const target = keys.find((k) => k.id === id);
    if (!target) { res.status(404).json({ error: "key not found" }); return; }
    await saveKeys(owner, keys.filter((k) => k.id !== id));
    // The stored hash is not reversible to the token; delete the key entry by sweeping known hashes.
    const hashKeys = await kvKeys("mcp:key:").catch(() => [] as string[]);
    for (const k of hashKeys) {
      const raw = await kvGet(k).catch(() => null);
      if (raw && JSON.parse(raw).id === id) await kvSet(k, JSON.stringify({ revoked: true, at: new Date().toISOString() }));
    }
    res.json({ revoked: id });
  });
}

/* ------------------------------ confirmations ------------------------------ */

interface ConfirmRecord {
  owner: string;
  kind: "transfer" | "audit";
  spec?: string;
  target?: string;
  amount?: string;
  budget?: string;
  label: string;
  exp: number;
}

async function newConfirmation(owner: Address, plan: Omit<ConfirmRecord, "owner" | "exp">): Promise<string> {
  const token = `mcpcf_${randomBytes(16).toString("hex")}`;
  await kvSet(`mcp:confirm:${sha256Hex(token)}`, JSON.stringify({ ...plan, owner: owner.toLowerCase(), exp: Date.now() + CONFIRM_TTL_MS }));
  return token;
}

async function takeConfirmation(owner: Address, token: string): Promise<{ rec?: ConfirmRecord; error?: string }> {
  const hash = sha256Hex(token);
  const raw = await kvGet(`mcp:confirm:${hash}`).catch(() => null);
  if (!raw) return { error: "Confirmation token not found or already used. Run prepare_financial_task again." };
  let rec: ConfirmRecord;
  try { rec = JSON.parse(raw) as ConfirmRecord; } catch { return { error: "Corrupt confirmation token" }; }
  if (rec.owner !== owner.toLowerCase()) return { error: "This confirmation belongs to a different wallet." };
  if (rec.exp < Date.now()) return { error: "This confirmation expired (they last 2 minutes). Run prepare_financial_task again." };
  if (!await kvSetIfAbsent(`mcp:used:${hash}`, "1")) return { error: "This confirmation was already used." };
  return { rec };
}

/* -------------------------------- spending --------------------------------- */

async function dailySpend(owner: Address, asset = "USDC"): Promise<bigint> {
  const key = `mcp:spend:${asset.toLowerCase()}:${owner.toLowerCase()}:${new Date().toISOString().slice(0, 10)}`;
  const raw = await kvGet(key).catch(() => null);
  // legacy USDC records were stored without the asset prefix — keep counting them for USDC
  if (!raw && asset === "USDC") {
    const legacy = await kvGet(`mcp:spend:${owner.toLowerCase()}:${new Date().toISOString().slice(0, 10)}`).catch(() => null);
    return legacy ? BigInt(legacy) : 0n;
  }
  return raw ? BigInt(raw) : 0n;
}
async function addSpend(owner: Address, amountRaw: bigint, asset = "USDC") {
  const key = `mcp:spend:${asset.toLowerCase()}:${owner.toLowerCase()}:${new Date().toISOString().slice(0, 10)}`;
  await kvSet(key, ((await dailySpend(owner, asset)) + amountRaw).toString());
}

/* --------------------------------- output ---------------------------------- */

const text = (md: string) => ({ content: [{ type: "text" as const, text: md }] });
const fail = (md: string) => ({ content: [{ type: "text" as const, text: md }], isError: true });

function txLink(chainId: ChainId, tx?: string) {
  const explorer = chainId === "reactive-lasna" ? NATIVE_CHAINS["reactive-lasna"].explorer : CCTP_CHAINS[chainId].explorer;
  return tx ? `[${tx}](${explorer}/tx/${tx})` : "—";
}

function receiptMarkdown(taskId: string, cp: Awaited<ReturnType<typeof loadCheckpoint>>, taskStatus: number | null): string {
  if (!cp) return `### Task #${taskId}\nStatus: ${taskStatus != null ? (["OPEN","LOCKED","REASSIGNED","SUBMITTED","COMPLETED","DISPUTED","FAILED"][taskStatus] ?? "?") : "unknown"} (no checkpoint yet).`;
  const rows: string[] = [`### Task #${taskId} — ${cp.stage === "DELIVERY_VERIFIED" ? "Completed On-Chain" : cp.stage}`];
  if (cp.spec) rows.push(`- ${cp.spec.mode === "DIRECT_TRANSFER" ? "Direct transfer" : "CCTP V2 bridge"}: **${cp.spec.amount} ${cp.spec.asset === 'ETH' ? 'ETH' : cp.spec.asset === 'LREACT' ? 'lREACT' : 'USDC'}** ${chainLabel(cp.spec.src)}${cp.spec.mode === "CROSS_CHAIN_BRIDGE" ? ` → ${chainLabel(cp.spec.dst)}` : ""} to \`${cp.spec.recipient}\``);
  rows.push(`- Lock: ${txLink("base-sepolia", cp.approve?.tx)}`);
  if (cp.burn?.tx) rows.push(`- Burn: ${txLink(cp.spec!.src, cp.burn.tx)}`);
  if (cp.mint?.tx) rows.push(`- Mint: ${txLink(cp.spec!.dst, cp.mint.tx)}`);
  if (cp.delivery?.tx) rows.push(`- Delivery: ${txLink(cp.spec!.dst, cp.delivery.tx)}`);
  if (cp.settle?.tx) rows.push(`- Watchdog fee settled (${cp.settle.by === "Reactive Callback" ? "**Settled via Reactive Callback** — trustless, no backend action" : cp.settle.by === "Backend Fallback" ? "backend fallback approveWork" : "auto-settled"}): ${txLink("base-sepolia", cp.settle.tx)}`);
  if (cp.failover?.callbackTx) rows.push(`- **Reactive Failover Verified** — callback: ${txLink("base-sepolia", cp.failover.callbackTx)}${cp.failover.reactiveTx ? ` · reaction: ${cp.failover.reactiveTx}` : ""}`);
  return rows.join("\n");
}

interface TaskStep {
  n: number;
  label: string;
  status: "COMPLETED" | "IN_PROGRESS" | "PENDING" | "FAILED";
  detail?: string;
  explorer?: string;
  at?: string;
}

/** AutomationTree-style structured steps for live LLM progress streaming. */
function buildTaskSteps(cp: Awaited<ReturnType<typeof loadCheckpoint>>, taskStatus: number | null): TaskStep[] {
  const at = (stage: string) => cp?.history?.find((h) => h.stage === stage)?.at;
  const direct = cp?.spec?.mode === "DIRECT_TRANSFER";
  type RawStep = Omit<TaskStep, "status"> & { done: boolean; failed?: boolean };
  const raw: RawStep[] = [];
  raw.push({ n: 1, label: "Escrow & Watchdog Lock", done: Boolean(cp) || (taskStatus != null && taskStatus >= 1), detail: cp ? "0.01 USDC watchdog fee locked; Reactive heartbeat monitoring armed" : undefined, explorer: cp?.approve?.tx ? txLink("base-sepolia", cp.approve.tx) : undefined, at: at("ESCROW_LOCKED") });
  if (!direct) {
    raw.push({ n: 2, label: `CCTP V2 Burn (${cp?.spec ? chainLabel(cp.spec.src) : "Source Chain"})`, done: Boolean(cp?.burn?.verified), detail: cp?.burn?.verified && cp?.quote ? `${cp.quote.burnAmount} USDC burned` : undefined, explorer: cp?.burn?.tx && cp?.spec ? txLink(cp.spec.src, cp.burn.tx) : undefined, at: at("BURN_VERIFIED") });
    raw.push({ n: 3, label: "Circle Iris Attestation", done: Boolean(cp?.attestation), detail: cp?.attestation ? `${cp.attestation.signers?.length ?? "?"}/${cp.attestation.threshold ?? cp.attestation.signers?.length ?? "?"} attester signatures` : undefined, at: at("ATTESTATION_READY") });
    raw.push({ n: 4, label: `CCTP V2 Mint (${cp?.spec ? chainLabel(cp.spec.dst) : "Destination Chain"})`, done: Boolean(cp?.mint?.tx || cp?.mint?.verified), detail: cp?.mint?.tx ? undefined : cp?.mint ? "nonce already used — duplicate mint skipped" : undefined, explorer: cp?.mint?.tx && cp?.spec ? txLink(cp.spec.dst, cp.mint.tx) : undefined, at: at("MINT_VERIFIED") });
  }
  const delN = direct ? 2 : 5;
  raw.push({ n: delN, label: "Delivery & Auto-Settlement", done: Boolean(cp?.delivery?.verified), detail: cp?.delivery?.verified
    ? `${cp?.spec?.amount ?? ""} USDC delivered${cp?.settle?.verified ? ` · settled trustlessly${cp.settle.by ? ` via ${cp.settle.by}` : ""}` : " · settlement window open"}`
    : undefined, explorer: cp?.delivery?.tx && cp?.spec ? txLink(cp.spec.dst, cp.delivery.tx) : undefined, at: at("DELIVERY_VERIFIED") });
  const steps: TaskStep[] = [];
  let sawIncomplete = false;
  for (const r of raw) {
    const status: TaskStep["status"] = r.failed ? "FAILED" : r.done ? "COMPLETED" : sawIncomplete ? "PENDING" : "IN_PROGRESS";
    if (!r.done) sawIncomplete = true;
    steps.push({ n: r.n, label: r.label, status, ...(r.detail ? { detail: r.detail } : {}), ...(r.explorer ? { explorer: r.explorer } : {}), ...(r.at ? { at: r.at } : {}) });
  }
  if (cp?.failover?.callbackTx || cp?.failover?.reactiveTx) {
    steps.push({ n: 90, label: "Reactive Failover (Lasna 5318007)", status: "COMPLETED", detail: "missed heartbeat detected on-chain — Backup Agent resumed from checkpoint without duplicating any step", explorer: cp.failover.callbackTx ? txLink("base-sepolia", cp.failover.callbackTx) : undefined, at: cp.failover.at });
  }
  if (cp?.split?.legs?.length) {
    for (const leg of cp.split.legs) {
      steps.push({ n: 100 + cp.split.legs.indexOf(leg), label: `Split leg — ${leg.percent}% ${leg.action === "RETAIN" ? "retained on source" : leg.action === "DIRECT_TRANSFER" ? "direct transfer" : "bridged"}`, status: leg.verified ? "COMPLETED" : "IN_PROGRESS", detail: `${leg.amount} USDC${leg.recipient ? ` → ${leg.recipient.slice(0, 10)}…` : ""}`, ...(leg.delivery?.tx && cp?.spec ? { explorer: txLink(cp.spec.dst, leg.delivery.tx) } : {}) });
    }
  }
  return steps;
}

function stepsMarkdown(steps: TaskStep[]): string {
  const icon = (s: TaskStep["status"]) => s === "COMPLETED" ? "[x]" : s === "IN_PROGRESS" ? "[>]" : s === "FAILED" ? "[!]" : "[ ]";
  return steps.map((s) => `- ${icon(s.status)} **${s.label}** — ${s.status}${s.detail ? ` · ${s.detail}` : ""}${s.explorer ? ` · ${s.explorer}` : ""}`).join("\n");
}

function overallStatus(cp: Awaited<ReturnType<typeof loadCheckpoint>>, taskStatus: number | null): string {
  if (cp?.settle?.verified || cp?.stage === "DELIVERY_VERIFIED") return "COMPLETED";
  if (taskStatus === 4) return "COMPLETED";
  if (taskStatus === 6) return "FAILED";
  if (cp || (taskStatus != null && taskStatus >= 1)) return "IN_PROGRESS";
  return "PENDING";
}

function hopLink(chain: string, tx?: string): string {
  if (!tx) return "—";
  const base = chain === "lasna" ? `https://lasna.reactscan.net/tx/${tx}`
    : chain === "unichain-sepolia" ? `https://unichain-sepolia.blockscout.com/tx/${tx}`
    : `https://sepolia.basescan.org/tx/${tx}`;
  return `[\`${tx.slice(0, 10)}…${tx.slice(-6)}\`](${base})`;
}

/** Structured 3-Hop Reactive Proof: origin event -> Lasna react() execution -> destination callback.
    Built from the indexer proof loops plus checkpoint failover data for in-flight tasks. */
export async function reactiveProofMarkdown(
  taskId: string,
  cp: Awaited<ReturnType<typeof loadCheckpoint>>,
  proof: { loops: { kind: string; originTx?: string; reactiveTx?: string; callbackTx?: string; originChainId?: number }[] } | undefined,
): Promise<string> {
  const loops: { label: string; originTx?: string; reactiveTx?: string; callbackTx?: string; originChainId?: number }[] = [];
  // Strict RPC verification gate: hashes that do not confirm on their matching chain are
  // stripped before they can render as dead or wrong-chain links in a receipt.
  const verified = proof ? await verifyProofHashes(proof as never).catch(() => proof) : undefined;
  for (const l of verified?.loops ?? []) {
    loops.push({
      label: l.kind === "autoRelease" ? "Trustless Auto-Settlement" : l.kind === "failover" ? "Reactive Failover Handoff" : l.kind,
      originTx: l.originTx, reactiveTx: l.reactiveTx, callbackTx: l.callbackTx, originChainId: l.originChainId,
    });
  }
  if (!loops.length && cp?.failover?.callbackTx) {
    loops.push({ label: "Reactive Failover Handoff", reactiveTx: cp.failover.reactiveTx, callbackTx: cp.failover.callbackTx });
  }
  if (!loops.length) return "";
  const lasnaLink = (tx?: string) => tx ? `[\`${tx.slice(0, 10)}…${tx.slice(-6)}\`](https://lasna.reactscan.net/tx/${tx})` : "—";
  const out = ["", "### 3-Hop Reactive Proof"];
  for (const l of loops) {
    // CRON-detected loops originate from a Lasna cron tick — label and link it as Lasna,
    // never as a Base Sepolia transaction.
    const cronOrigin = l.originChainId === 5318007 || l.originChainId === 1597;
    const hop1 = cronOrigin
      ? `1. Hop 1 — CRON tick detection (Lasna): ${lasnaLink(l.originTx)}`
      : `1. Hop 1 — Origin event (Base Sepolia): ${hopLink("base-sepolia", l.originTx)}`;
    out.push(`**${l.label}**`);
    out.push(hop1);
    out.push(`2. Hop 2 — Lasna \`react()\` execution (5318007): ${lasnaLink(l.reactiveTx)}`);
    out.push(`3. Hop 3 — Callback execution (Base Sepolia): ${hopLink("base-sepolia", l.callbackTx)}`);
    const lat = await loopLatency({ kind: l.label, originTx: l.originTx, reactiveTx: l.reactiveTx, callbackTx: l.callbackTx, originChainId: l.originChainId }).catch(() => null);
    if (lat) {
      out.push(`- Latency (real RPC block timestamps): origin→react **${lat.originToReactSec}s** · react→callback **${lat.reactToCallbackSec}s** · total loop **${lat.totalReactiveLoopSec}s**`);
    }
  }
  const ai = await loadRecovery(taskId).catch(() => null);
  if (ai) {
    out.push("", "### AI Recovery Model (on-chain event -> live model)");
    out.push(`- Trigger: Reactive Failover Callback${ai.triggeredByTx ? ` [\`${ai.triggeredByTx.slice(0, 10)}…${ai.triggeredByTx.slice(-6)}\`](https://sepolia.basescan.org/tx/${ai.triggeredByTx})` : ""} -> live AI recovery decision`);
    out.push(`- Model: ${ai.model} · latency ${ai.latencyMs}ms · ${ai.decidedBy}${ai.guardrailOverride ? " (guardrail-clamped)" : ""}`);
    out.push(`- Decision: **${ai.action}** · doubleBurnPrevented=${ai.doubleBurnPrevented}`);
    out.push(`- Reasoning: "${ai.reasoning}"`);
    out.push(`- decisionHash (sha256 prompt+response): \`${ai.decisionHash}\``);
  }
    return out.join("\n");
}

const CANCEL_LINE = "[MCP Client Stopped] Connection aborted by user — Primary Agent heartbeats suspended; Reactive Watchdog taking over";

/* ------------------------------ server build ------------------------------- */

/* Stateful MCP sessions — strict clients (Gemini connectors) require a real
   mcp-session-id and route subsequent requests through it. In-memory by design:
   a redeploy simply makes clients re-initialize; keys and confirmations live in the DB. */
type McpSession = { transport: StreamableHTTPServerTransport; server: McpServer; owner: string; lastSeen: number; resRef: { current: express.Response | null; gone: boolean } };
const mcpSessions = new Map<string, McpSession>();
const MCP_SESSION_TTL_MS = 2 * 60 * 60 * 1000;
setInterval(() => {
  const now = Date.now();
  for (const [id, sess] of mcpSessions) {
    if (now - sess.lastSeen > MCP_SESSION_TTL_MS) {
      mcpSessions.delete(id);
      sess.transport.close().catch(() => {});
      sess.server.close().catch(() => {});
    }
  }
}, 10 * 60 * 1000).unref();


export function mountMcp(deps: McpDeps) {
  return async (req: express.Request, res: express.Response) => {
    if (!deps.enabled) { res.status(404).json({ error: "MCP server is testnet-only" }); return; }
    // Bearer header is canonical. Query-param fallback exists for MCP clients that cannot send
    // custom auth headers (e.g. Gemini connectors, which offer OAuth-only settings). Keys are
    // user-scoped, rate-limited, and capped per-transaction exactly as with the header.
    const queryKey = typeof req.query.key === "string" && /^sm_mcp_[0-9a-f]{48}$/.test(req.query.key) ? `Bearer ${req.query.key}` : "";
    const match = TOKEN_RE.exec(String(req.headers.authorization ?? "") || queryKey);
    console.log(`[mcp] ${req.method} auth=${req.headers.authorization ? "header" : queryKey ? "query" : "none"} accept=${String(req.headers.accept ?? "").slice(0, 60)} ua=${String(req.headers["user-agent"] ?? "").slice(0, 40)}`);
    const unauth = (message: string) => {
      res.setHeader("WWW-Authenticate", 'Bearer realm="snowmoon-mcp"');
      res.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message }, id: null });
    };
    if (!match) {
      unauth("Missing or malformed Bearer token. Generate an sm_mcp_ key in the SnowMoon Omni app (Connect AI).");
      return;
    }
    const key = await lookupKey(match[1]!);
    if (!key) {
      unauth("Invalid or revoked MCP key.");
      return;
    }
    if (req.method === "HEAD") { res.status(200).end(); return; }

    // Stateful session routing: requests carrying a known mcp-session-id go to that session's
    // transport (GET stream, POST messages, DELETE termination all handled by the SDK transport).
    const sidHeader = String(req.headers["mcp-session-id"] ?? "");
    if (sidHeader) {
      const sess = mcpSessions.get(sidHeader);
      if (!sess) {
        res.status(404).json({ jsonrpc: "2.0", error: { code: -32001, message: "Unknown or expired session. Re-initialize." }, id: null });
        return;
      }
      sess.lastSeen = Date.now();
      sess.resRef.current = res;
      sess.resRef.gone = false;
      res.on("close", () => { if (sess.resRef.current === res) sess.resRef.gone = true; });
      try {
        await sess.transport.handleRequest(req, res, req.body);
      } catch (e) {
        if (!res.headersSent) res.status(400).json({ jsonrpc: "2.0", error: { code: -32600, message: errMsg(e) }, id: null });
      }
      return;
    }

    if (req.method === "GET") {
      // Probe / browser-style GET without a session: spec-compliant keepalive stream.
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(": snowmoon-mcp stream open\n\n");
      const beat = setInterval(() => { try { res.write(": ping\n\n"); } catch { /* closed */ } }, 25_000);
      req.on("close", () => clearInterval(beat));
      return;
    }
    if (req.method === "DELETE") { res.status(200).json({ ok: true }); return; }
    if (req.method !== "POST") { res.status(405).json({ error: "Streamable HTTP: POST JSON-RPC messages to /mcp" }); return; }
    if (!(await rateLimit(match[1]!))) {
      res.status(429).json({ jsonrpc: "2.0", error: { code: -32029, message: "Rate limit exceeded (120 req/min)." }, id: null });
      return;
    }
    const owner = getAddress(key.owner);

    const iconBase = `https://${String(req.headers.host ?? "")}`;
    const server = new McpServer({
      name: "snowmoon-omni",
      version: "1.0.0",
      title: "SnowMoon Omni",
      websiteUrl: "https://snowmoon-omni-app.vercel.app",
      icons: [
        { src: `${iconBase}/icon.png`, mimeType: "image/png", sizes: ["256x256"] },
        { src: `${iconBase}/favicon.svg`, mimeType: "image/svg+xml", sizes: ["any"] },
      ],
    } as never);

    type Extra = { sendNotification: (n: ServerNotification) => Promise<void>; _meta?: { progressToken?: unknown }; signal: AbortSignal };
    const sendProgress = async (extra: Extra, step: number, total: number, message: string) => {
      await extra.sendNotification({
        method: "notifications/progress",
        params: { progressToken: extra._meta?.progressToken ?? `snowmoon-${Date.now()}`, progress: step, total, message },
      } as never).catch(() => {});
      await extra.sendNotification({ method: "notifications/message", params: { level: "info", data: message } } as never).catch(() => {});
    };

    /* ------------------------------- tools ---------------------------------- */

    server.registerTool("get_wallet_status", {
      title: "Get wallet status",
      description: "Returns the user's SnowMoon Native Wallet address with live USDC and native ETH balances on Base Sepolia and Unichain Sepolia plus lREACT on Reactive Lasna (5318007) — all fully transferable — and the faucet link if funds are low.",
    }, async () => {
      try {
        const wallet = await getUserNativeWallet(owner);
        if (!wallet) return fail("No SnowMoon Native Wallet is linked to this MCP key's owner. Create one in the SnowMoon Omni app first (1-click).");
        const rows = await Promise.all(CCTP_CHAIN_IDS.map((id) => chainBalance(id, wallet.address)));
        const lreact = await nativeGasBalance("reactive-lasna", wallet.address).catch(() => "0");
        const lines = [`### SnowMoon Wallet\n\`${wallet.address}\`\n`];
        let low = false;
        for (const row of rows) {
          if (row.error) { lines.push(`- **${row.label}:** RPC error — ${row.error}`); continue; }
          if (parseFloat(row.usdc) < 0.01 || parseFloat(row.gas) < 0.0001) low = true;
          lines.push(`- **${row.label}:** ${row.usdc} USDC · ${row.gas} ${row.gasSymbol}`);
        }
        lines.push(`- **Reactive Lasna:** ${parseFloat(lreact).toFixed(4)} lREACT`);
        if (low) lines.push(`\nFunds are low — claim free testnet USDC: https://faucet.circle.com`);
        return text(lines.join("\n"));
      } catch (e) { return fail(`Wallet check failed: ${errMsg(e).slice(0, 200)}`); }
    });

    server.registerTool("prepare_financial_task", {
      title: "Prepare a transfer or bridge",
      description:
        "Step 1 of 2. Runs the full 6-point Pre-Flight Gate for a DIRECT_TRANSFER (same-chain USDC send) or CROSS_CHAIN_BRIDGE (Base Sepolia ⇄ Unichain Sepolia via CCTP V2). " +
        "Returns either exact Action Required blockers or a PREFLIGHT_OK plan with a single-use confirmationToken (expires in 2 minutes). " +
        "Never sends funds — call execute_financial_task only after the user explicitly confirms.",
      inputSchema: {
        mode: z.enum(["DIRECT_TRANSFER", "CROSS_CHAIN_BRIDGE"]).optional().describe("Required for transfers; bridges need src + dst."),
        src: z.enum(["base-sepolia", "unichain-sepolia", "reactive-lasna"]).optional().describe("Source chain (required for bridges)."),
        dst: z.enum(["base-sepolia", "unichain-sepolia", "reactive-lasna"]).optional().describe("Destination chain (required for bridges)."),
        amount: z.string().describe("Amount as a decimal string, e.g. \"2.5\"."),
        asset: z.enum(["USDC", "ETH", "LREACT"]).optional().describe("Asset to move — USDC (default), native ETH, or native lREACT on Reactive Lasna. ETH/LREACT are same-chain direct transfers only (never bridged); LREACT lives on reactive-lasna."),
        recipient: z.string().optional().describe("0x… recipient address. Optional for bridges — defaults to the owner's own SnowMoon Wallet (self-bridge). Required for direct transfers."),
      },
    }, async (args) => {
      try {
        const fields: CctpFields = { amount: args.amount };
        if (args.asset) fields.asset = args.asset;
        if (args.recipient) fields.recipient = args.recipient;
        if (args.mode) fields.mode = args.mode;
        if (args.src) fields.src = args.src;
        if (args.dst) fields.dst = args.dst;
        const pf: Preflight = await runPreflight(fields, [], { owner });
        if (pf.fields.src && ![...CCTP_CHAIN_IDS, "reactive-lasna"].includes(pf.fields.src)) return fail(`Chain "${pf.fields.src}" is not allowed. Only Base Sepolia, Unichain Sepolia and Reactive Lasna are reachable.`);
        const capDecimals = pf.spec?.asset === "ETH" || fields.asset === "ETH" || pf.spec?.asset === "LREACT" || fields.asset === "LREACT" ? 18 : 6;
        const amountRaw = pf.spec ? parseUnits(pf.spec.amount, capDecimals) : (pf.fields.amount && /^\d+(\.\d+)?$/.test(pf.fields.amount) ? parseUnits(pf.fields.amount, capDecimals) : null);
        if (amountRaw !== null) {
          const capAsset = pf.spec?.asset === "LREACT" || fields.asset === "LREACT" ? "LREACT" : capDecimals === 18 ? "ETH" : "USDC";
          if (amountRaw > parseUnits(key.perTxUsdc, capDecimals)) return fail(`**Action Required** — ${pf.fields.amount ?? pf.spec?.amount} ${capAsset} exceeds this key's per-transaction cap of ${key.perTxUsdc} ${capAsset}. Raise the cap in the app's Connect AI modal, or send a smaller amount.`);
          const spent = await dailySpend(owner, capAsset);
          if (spent + amountRaw > parseUnits(key.dailyUsdc, capDecimals)) {
            return fail(`**Action Required** — this would exceed the key's daily cap of ${key.dailyUsdc} ${capAsset} (already used ${formatUnits(spent, capDecimals)} today). Try again tomorrow or raise the cap.`);
          }
        }
        if (!pf.ok) {
          const lines = [`### Pre-Flight: Action Required`];
          for (const c of pf.checks) if (c.status !== "pass") lines.push(`- ${c.label}: ${c.detail}`);
          if (pf.faucetUrl) lines.push(`\nFund the wallet: ${pf.faucetUrl}`);
          return text(lines.join("\n"));
        }
        const token = await newConfirmation(owner, {
          kind: "transfer", spec: encodeCctpSpec(pf.spec!),
          label: pf.spec!.mode === "DIRECT_TRANSFER"
            ? `Send ${pf.spec!.amount} ${pf.spec!.asset === "ETH" ? "ETH" : pf.spec!.asset === "LREACT" ? "lREACT" : "USDC"} on ${chainLabel(pf.spec!.src)} to ${pf.spec!.recipient}`
            : `Bridge ${pf.spec!.amount} USDC ${chainLabel(pf.spec!.src)} → ${chainLabel(pf.spec!.dst)} to ${pf.spec!.recipient}`,
        });
        const lines = [`### Pre-Flight Verified\n`, `**Plan:** ${pf.spec!.mode === "DIRECT_TRANSFER" ? "Direct transfer" : "CCTP V2 bridge"} — **${pf.spec!.amount} ${pf.spec!.asset === 'ETH' ? 'ETH' : pf.spec!.asset === 'LREACT' ? 'lREACT' : 'USDC'}** to \`${pf.spec!.recipient}\``, `Route: ${chainLabel(pf.spec!.src)}${pf.spec!.mode === "CROSS_CHAIN_BRIDGE" ? ` → ${chainLabel(pf.spec!.dst)}` : ""}`, `Watchdog fee: ${MCP_WATCHDOG_USDC} USDC (auto-settled after verified delivery)`, ``, `**Checks:** ${pf.checks.map((c) => `${c.status === "pass" ? "✓" : "!"} ${c.label}`).join(" · ")}`, ``, `**To execute:** confirm with the user, then call \`execute_financial_task\` with:`, `\`\`\``, `confirmationToken: "${token}"`, `\`\`\``, `_Expires in 2 minutes; single use._`];
        return text(lines.join("\n"));
      } catch (e) { return fail(`Pre-flight failed: ${errMsg(e).slice(0, 300)}`); }
    });

    const runLocked = async (
      extra: Extra,
      rec: ConfirmRecord, wallet: NativeWallet, request: express.Request,
      clientGone: () => boolean,
      waitForCompletion = true,
    ): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }> => {
      const isTransfer = rec.kind === "transfer";
      const target = isTransfer ? rec.spec! : rec.target!;
      const lockAmount = parseUnits(isTransfer ? MCP_WATCHDOG_USDC : rec.budget ?? MCP_WATCHDOG_USDC, 6);
      if (!isTransfer && lockAmount > parseUnits(key.perTxUsdc, 6)) return fail(`Budget exceeds this key's per-transaction cap of ${key.perTxUsdc} USDC.`);
      const lockId = `mcp-${sha256Hex(`${owner.toLowerCase()}:${target}:${Date.now()}`).slice(0, 24)}`;
      // Stop window 1 of 2: before the escrow lock, a disconnect aborts cleanly — zero funds moved.
      if (extra.signal.aborted || clientGone()) return text(`Cancelled before execution — nothing was locked or sent.`);
      const result = await deps.circleLockTask(owner, wallet, {
        primary: deps.agents.primary, backup: deps.agents.backup, amount: lockAmount.toString(),
        heartbeat: String(MCP_TIMERS.heartbeat), execution: String(MCP_TIMERS.execution), review: String(MCP_TIMERS.review), target,
      }, lockId);
      if (!result.ok) return fail(`**${(result.body as { error?: string }).error ?? "Lock failed"}**`);
      const taskId = result.taskId;
      const spentSpec = isTransfer ? parseCctpSpec(target) : null;
      await addSpend(owner, isTransfer ? parseUnits(spentSpec?.amount ?? "0", spentSpec?.asset === "ETH" || spentSpec?.asset === "LREACT" ? 18 : 6) : lockAmount, spentSpec?.asset === "LREACT" ? "LREACT" : spentSpec?.asset === "ETH" ? "ETH" : "USDC");
      await sendProgress(extra, 2, 6, `ESCROW_LOCKED — task #${taskId} created on-chain (${txLink("base-sepolia", result.txs.create)})`);
      deps.push("ok", `#${taskId} [MCP] ${rec.label} — locked via remote MCP client (${key.id})`);

      // Non-blocking mode: execution is driven autonomously by the backend escrow indexer (the polling
      // loop below only observes), so returning here never affects the run — the worker keeps executing
      // and the client streams live progress by polling get_task_status.
      if (!waitForCompletion) {
        const cp = await loadCheckpoint(taskId).catch(() => null);
        const steps = buildTaskSteps(cp, 1);
        return text(
          `### Task #${taskId} — IN_PROGRESS\n\n` +
          `Escrow locked on-chain. The execution worker is now running autonomously in the background (survives client disconnects; Reactive failover protects it end-to-end).\n\n` +
          `**Poll \`get_task_status\` with taskId "${taskId}" every few seconds and cleanly summarize each newly COMPLETED step for the user until status === "COMPLETED".**\n\n` +
          `\`\`\`json\n${JSON.stringify({ status: "IN_PROGRESS", taskId, message: "Escrow locked. Poll get_task_status(taskId) for live checkpoint updates.", steps }, null, 2)}\n\`\`\`\n\n` +
          stepsMarkdown(steps)
        );
      }

      // Poll the checkpoint and stream progress until delivery, failover or timeout.
      const STAGES: Record<string, number> = { PREFLIGHT_OK: 1, ESCROW_LOCKED: 2, BURN_VERIFIED: 3, ATTESTATION_READY: 4, MINT_VERIFIED: 5, DELIVERY_VERIFIED: 6 };
      const deadline = Date.now() + 8 * 60_000;
      let last = "";
      while (Date.now() < deadline) {
        if (extra.signal.aborted || clientGone()) {
          // Stop window 2 of 2: after the lock, behave exactly like the web app's Dark Red Stop —
          // halt the Primary's heartbeats so Reactive detects the miss on-chain and fails over.
          deps.stoppedByUser.add(taskId);
          deps.push("alert", `#${taskId} ${CANCEL_LINE}`);
          deps.killPrimary();
          deps.push("reactive", `#${taskId} Reactive watchdog on ${deps.networkLabel} is counting the heartbeat timeout; a miss records a strike and fails over to the Backup Agent`);
          return text(`### ${CANCEL_LINE}\n\nTask **#${taskId}** was halted mid-execution after the escrow lock. The Reactive watchdog on ${deps.networkLabel} is now counting the heartbeat timeout; the Backup Agent will finish ${isTransfer ? "the delivery" : "the audit"} from the verified checkpoint and auto-settle. Run \`get_task_status\` with taskId **${taskId}** for the receipt.`);
        }
        const cp = await loadCheckpoint(taskId).catch(() => null);
        const step = cp ? STAGES[cp.stage] ?? 2 : 2;
        if (cp && cp.stage !== last) {
          last = cp.stage;
          await sendProgress(extra, step, 6, `${cp.stage}${cp.stage === "DELIVERY_VERIFIED" ? " — delivered; trustless Reactive settlement window open (Lasna CRON sweep → onReviewTimeout)" : ""}`);
        }
        if (cp?.stage === "DELIVERY_VERIFIED" && !cp.settle?.verified && last !== "SETTLING") {
          last = "SETTLING";
          await sendProgress(extra, 6, 6, "SETTLING — awaiting the Reactive onReviewTimeout callback; backend approveWork is fallback only");
        }
        const job = [...deps.jobs.values()].find((j) => j.taskId.toString() === taskId);
        const settled = isTransfer && cp?.settle?.verified;
        const done = settled || (!isTransfer && (cp?.stage === "DELIVERY_VERIFIED" || (job && ["submitted"].includes(job.phase)))) || (job && job.phase === "halted");
        if (done || (!isTransfer && job && ["submitted", "submitted"].includes(job.phase))) {
          const task = await deps.chain.getTask(BigInt(taskId)).catch(() => null);
          const proof = await reactiveProofMarkdown(taskId, cp, deps.proofFor?.(BigInt(taskId)));
          return text(`### Task #${taskId} — ${isTransfer ? "Execution Receipt" : "Audit Complete"}\n\n${receiptMarkdown(taskId, cp, task?.status ?? null)}${proof}`);
        }
        if (job && ["halted", "lost", "failed"].includes(job.phase)) {
          return text(`### Task #${taskId} — halted\n\n${receiptMarkdown(taskId, cp, null)}${reactiveProofMarkdown(taskId, cp, deps.proofFor?.(BigInt(taskId)))}\n\nThe Backup Agent may pick this up via Reactive failover — check \`get_task_status\` shortly.`);
        }
        await new Promise((r) => setTimeout(r, 2500));
      }
      return text(`### Task #${taskId} — still running\n\n${receiptMarkdown(taskId, await loadCheckpoint(taskId).catch(() => null), null)}\n\nExecution exceeded the live window; poll \`get_task_status\` for completion.`);
    };

    server.registerTool("execute_financial_task", {
      title: "Execute a confirmed transfer or bridge",
      description:
        "Step 2 of 2. Requires a valid confirmationToken from prepare_financial_task (explicitly confirmed by the user). " +
        "Locks a 0.01 USDC watchdog fee in escrow, runs the transfer or CCTP V2 bridge with live progress notifications, and auto-settles on RPC-verified delivery.",
      inputSchema: {
        confirmationToken: z.string().describe("Single-use token returned by prepare_financial_task (2-minute validity)."),
        waitForCompletion: z.boolean().optional().describe("Default false: lock escrow, dispatch execution in the background and return immediately with IN_PROGRESS — then poll get_task_status(taskId) every few seconds and summarize each newly COMPLETED step for the user until status is COMPLETED. Pass true only if the user explicitly asks to block until the final receipt."),
      },
    }, async (args, extra) => {
      try {
        const { rec, error } = await takeConfirmation(owner, args.confirmationToken);
        if (error) return fail(`**Confirmation rejected** — ${error}`);
        if (rec!.kind !== "transfer") return fail("This confirmation is for an audit — use run_repo_audit.");
        const wallet = await getUserNativeWallet(owner);
        if (!wallet) return fail("No SnowMoon Native Wallet found for this key's owner. Create one in the app first.");
        const spec = parseCctpSpec(rec!.spec!);
        if (!spec) return fail("Confirmation plan is corrupt.");
        return await runLocked(extra, rec!, wallet, req, () => resRef.gone, args.waitForCompletion === true);
      } catch (e) { return fail(`Execution failed: ${errMsg(e).slice(0, 300)}`); }
    });

    server.registerTool("run_repo_audit", {
      title: "Run a repo security audit",
      description:
        "Runs the Pre-Flight public-repo check and executes a SnowMoon Omni smart-contract security audit, including official Reactive MCP verification (check_rc_source / validate_subscription). " +
        "The audit budget is locked in escrow and paid by the Primary Agent. Accepts an optional confirmationToken — supply one from prepare_financial_task for budget enforcement.",
      inputSchema: {
        target: z.string().describe("Public GitHub repository URL, contract address, or audit brief."),
        budget: z.string().optional().describe(`USDC audit budget, max ${"5"} by default. Defaults to ${MCP_WATCHDOG_USDC}.`),
        confirmationToken: z.string().optional().describe("Optional token from prepare_financial_task to lock the budget."),
      },
    }, async (args, extra) => {
      try {
        const target = args.target.trim();
        if (!target || target.length > 200_000) return fail("A target (repo URL, contract address or audit brief) is required.");
        const wallet = await getUserNativeWallet(owner);
        if (!wallet) return fail("No SnowMoon Native Wallet found for this key's owner. Create one in the app first.");
        const budget = (args.budget && /^[0-9.]+$/.test(args.budget)) ? String(Math.min(parseFloat(args.budget), parseFloat(key.perTxUsdc))) : MCP_WATCHDOG_USDC;
        if (args.confirmationToken) {
          const { error } = await takeConfirmation(owner, args.confirmationToken);
          if (error) return fail(`**Confirmation rejected** — ${error}`);
        }
        const spent = await dailySpend(owner);
        if (spent + parseUnits(budget, 6) > parseUnits(key.dailyUsdc, 6)) return fail(`Daily cap of ${key.dailyUsdc} USDC would be exceeded.`);
        return await runLocked(extra, { kind: "audit", target, budget, label: `Audit ${target.slice(0, 80)}`, owner: owner.toLowerCase(), exp: Date.now() }, wallet, req, () => resRef.gone);
      } catch (e) { return fail(`Audit failed: ${errMsg(e).slice(0, 300)}`); }
    });

    server.registerTool("test_telegram_notification", {
      description: "Send a test SnowMoon receipt to the Telegram account linked to this wallet. If Telegram is not linked yet, returns a 1-click connect link for @SnowMoonOmni_bot.",
      inputSchema: {},
    }, async () => {
      if (!deps.testTelegram) return fail("telegram test tool unavailable on this backend");
      const msg = await deps.testTelegram(owner);
      return text(msg);
    });

    server.registerTool("create_automation_rule", {
      title: "Create an autonomous automation rule",
      description:
        "Set-it-and-forget-it: arms a persistent rule that fires autonomously when a real USDC deposit lands in the owner's SnowMoon wallet on the configured source chain (Base Sepolia. " +
        "The Reactive Network watcher on Lasna picks up the deposit on-chain and SnowMoon executes the pipeline with zero manual clicks — " +
        "protected by CRON failover, the AI recovery model and trustless auto-settlement. Never moves funds at creation time.",
      inputSchema: {
        triggerType: z.enum(["BALANCE_ABOVE", "INCOMING_TRANSFER_ABOVE"]).describe("BALANCE_ABOVE: fire when the wallet balance passes the threshold; INCOMING_TRANSFER_ABOVE: fire when a single deposit is at least the threshold."),
        thresholdAmount: z.string().describe("USDC decimal string, minimum 0.5 — e.g. \"50\" for production, down to \"0.5\" for testing."),
        actionType: z.enum(["BRIDGE_AND_SEND", "DIRECT_TRANSFER"]).describe("BRIDGE_AND_SEND: CCTP V2 bridge from the source chain to the other chain (Base ↔ Unichain) then deliver; DIRECT_TRANSFER: same-chain send on Base Sepolia."),
        amountMode: z.enum(["EXCESS_ABOVE_THRESHOLD", "FIXED_AMOUNT", "FULL_BALANCE", "DEPOSIT_AMOUNT"]).describe("How much to move when the rule fires. DEPOSIT_AMOUNT routes the exact incoming deposit and requires INCOMING_TRANSFER_ABOVE."),
        fixedAmount: z.string().optional().describe("Required for FIXED_AMOUNT — decimal string, e.g. \"0.15\"."),
        recipientInput: z.string().optional().describe("0x… address OR a real ENS name (e.g. vitalik.eth) — resolved live on Ethereum mainnet; required unless splits are supplied."),
        splits: z.array(z.object({
          percent: z.number().describe("Leg percentage; all legs must total exactly 100."),
          action: z.enum(["RETAIN", "DIRECT_TRANSFER", "BRIDGE_AND_SEND"]).describe("RETAIN keeps this percentage in the SnowMoon wallet on the source chain; DIRECT_TRANSFER sends same-chain; BRIDGE_AND_SEND routes it through CCTP V2 to the destination chain."),
          recipientInput: z.string().optional().describe("Required for transfer/bridge legs: 0x address or ENS name resolved on Ethereum mainnet."),
          dst: z.enum(["base-sepolia", "unichain-sepolia"]).optional().describe("Destination for BRIDGE_AND_SEND legs; defaults to the opposite chain."),
        })).optional().describe("Optional 2-8 percentage-routed legs executed atomically in one escrow workflow. Percentages must total exactly 100."),
        mode: z.enum(["ONE_TIME", "RECURRING"]).describe("ONE_TIME completes after one successful run; RECURRING keeps firing with the cooldown."),
        cooldownSeconds: z.number().optional().describe("Minimum seconds between runs (min 60, default 3600)."),
        maxSingleTxCap: z.string().optional().describe("Safety cap per execution in USDC (default \"1\")."),
        sourceChain: z.enum(["base-sepolia", "unichain-sepolia"]).optional().describe("Chain whose USDC deposits/balance the rule watches (default base-sepolia). BRIDGE_AND_SEND delivers on the other chain — unichain-sepolia source bridges back to Base Sepolia."),
        notifyTelegram: z.boolean().optional().describe("Send the Telegram receipt for this rule's executions (default true) — set false to silence this rule without disconnecting Telegram globally."),
        notifyEmail: z.boolean().optional().describe("Send the email receipt for this rule's executions (default true)."),
        senderFilter: z.string().optional().describe("Optional hybrid sender restriction: a 0x address or ENS name (resolved on Ethereum mainnet). When set, ONLY deposits whose Transfer `from` exactly matches fire the rule — deposits from any other sender are ignored. Omit for the default behavior where ANY sender may trigger."),
      },
    }, async (args) => {
      try {
        if (!deps.rules) return fail("Automation rules are not enabled on this deployment.");
        const result = await deps.rules.create(owner, args as Record<string, unknown>);
        if (!result.ok) return fail(`**Rule rejected** — ${result.error}`);
        const r = result.rule as Record<string, unknown>;
        const srcKey = (args as { sourceChain?: string }).sourceChain === "unichain-sepolia" ? "unichain-sepolia" : "base-sepolia";
        const srcLabel = srcKey === "base-sepolia" ? "Base Sepolia" : "Unichain Sepolia";
        const dstLabel = srcKey === "base-sepolia" ? "Unichain Sepolia" : "Base Sepolia";
        const amountText = args.amountMode === "FIXED_AMOUNT" ? `**${args.fixedAmount} USDC**` : args.amountMode === "FULL_BALANCE" ? "the full balance" : args.amountMode === "DEPOSIT_AMOUNT" ? "the exact incoming deposit" : "the excess above threshold";
        const splits = Array.isArray(r.splitLegs) ? r.splitLegs as { percent: number; action: string; amount?: string; recipient?: string; ensName?: string }[] : [];
        const splitSummary = splits.length
          ? splits.map((leg, index) => `  ${index + 1}. **${leg.percent}%** — ${leg.action === "RETAIN" ? `retain in the SnowMoon wallet on ${srcLabel}` : `${leg.action === "DIRECT_TRANSFER" ? `transfer on ${srcLabel}` : `bridge to ${dstLabel}`} for \`${leg.recipient}\`${leg.ensName ? ` (ENS: ${leg.ensName})` : ""}`}`).join("\n")
          : "";
        const thenText = splits.length
          ? `split ${amountText} atomically across ${splits.length} treasury legs:\n${splitSummary}`
          : `${args.actionType === "BRIDGE_AND_SEND" ? "bridge" : "transfer"} ${amountText} ${args.actionType === "BRIDGE_AND_SEND" ? `to ${dstLabel}` : `on ${srcLabel}`} for \`${r.resolvedRecipient}\`${r.ensName ? ` (ENS: ${r.ensName})` : ""}`;
        return text(`### Automation rule armed \u2014 ${r.id}\n` +
          `- Trigger: ${args.triggerType === "BALANCE_ABOVE" ? `wallet balance passes **${args.thresholdAmount} USDC**` : `a single deposit of at least **${args.thresholdAmount} USDC** lands`} on ${srcLabel}\n` +
          `- Then: ${thenText}\n` +
          `- ENS/Recipients: ${splits.length ? splits.filter((leg) => leg.recipient).map((leg) => `\`${leg.ensName ?? leg.recipient}\``).join(" · ") : `\`${r.ensName ?? r.resolvedRecipient}\``}\n` +
          (r.senderFilter ? `- Sender filter: only deposits from \`${r.senderFilterEns ?? r.senderFilter}\` fire this rule — every other sender is ignored\n` : "") +
          `- Max Single Tx Cap: **${String((r as { maxSingleTxCap?: string }).maxSingleTxCap ?? args.maxSingleTxCap ?? "1")} USDC**\n` +
          `- Cooldown: **${args.cooldownSeconds ?? 3600}s** · Mode: ${args.mode}\n` +
          `- Watchdog Escrow: **0.01 USDC** locked only when the rule fires\n` +
          `- Status: **ACTIVE** — the Lasna watcher subscription is armed on-chain; the rule survives redeploys and fires autonomously days or weeks later.` +
          (deps.notifyNote ? await deps.notifyNote(owner) : ""));
      } catch (e) { return fail(`Rule creation failed: ${errMsg(e).slice(0, 240)}`); }
    });

    server.registerTool("list_automation_rules", {
      title: "List automation rules",
      description: "Lists the owner's persistent automation rules with live USDC balance vs threshold progress, status, execution counts and linked task IDs.",
      inputSchema: {},
    }, async () => {
      try {
        if (!deps.rules) return fail("Automation rules are not enabled on this deployment.");
        const rules = await deps.rules.list(owner);
        if (!rules.length) return text("No automation rules yet — create one with `create_automation_rule`.");
        const lines = rules.map((r) => {
          const pct = typeof r.progressPct === "number" ? ` · ${r.progressPct}% of threshold` : "";
          const task = typeof r.lastTaskId === "string" ? ` · last run task #${r.lastTaskId}` : "";
          const splitText = Array.isArray(r.splitLegs) && r.splitLegs.length
            ? `split across ${r.splitLegs.length} legs (${r.splitLegs.map((leg: { percent: number; action: string }) => `${leg.percent}% ${leg.action === "RETAIN" ? "retain" : leg.action === "DIRECT_TRANSFER" ? "direct" : "bridge"}`).join(" · ")})`
            : `${r.actionType} ${r.amountMode === "FIXED_AMOUNT" ? `${r.fixedAmount} USDC` : r.amountMode} to \`${r.resolvedRecipient}\`${r.ensName ? ` (${r.ensName})` : ""}`;
          return `- **${r.id}** [${r.status}] ${r.triggerType} ${r.thresholdAmount} USDC → ${splitText} · balance ${r.liveBalance ?? "?"} USDC${pct} · runs ${r.executionCount}${task}`;
        });
        return text(`### Automation rules (${rules.length})\n` + lines.join("\n"));
      } catch (e) { return fail(`Listing failed: ${errMsg(e).slice(0, 200)}`); }
    });

    server.registerTool("toggle_automation_rule", {
      title: "Pause or resume an automation rule",
      description: "Pauses or resumes an existing automation rule by ID. Pausing never touches funds; a paused rule simply does not fire.",
      inputSchema: {
        ruleId: z.string().describe("Rule ID, e.g. rule_ab12cd34."),
        action: z.enum(["pause", "resume"]),
      },
    }, async (args) => {
      try {
        if (!deps.rules) return fail("Automation rules are not enabled on this deployment.");
        const result = await deps.rules.toggle(args.ruleId, owner, args.action === "pause");
        if (!result.ok) return fail(result.error ?? "unknown rule");
        return text(`Rule ${args.ruleId} ${args.action === "pause" ? "**PAUSED**" : "**ACTIVE** again"}.`);
      } catch (e) { return fail(`Toggle failed: ${errMsg(e).slice(0, 200)}`); }
    });

    server.registerTool("delete_automation_rule", {
      title: "Delete an automation rule",
      description: "Permanently deletes an automation rule by ID. Never touches funds — the rule simply stops existing.",
      inputSchema: { ruleId: z.string().describe("Rule ID, e.g. rule_ab12cd34.") },
    }, async (args) => {
      try {
        if (!deps.rules) return fail("Automation rules are not enabled on this deployment.");
        const result = await deps.rules.remove(args.ruleId, owner);
        if (!result.ok) return fail(result.error ?? "unknown rule");
        return text(`Rule ${args.ruleId} deleted.`);
      } catch (e) { return fail(`Delete failed: ${errMsg(e).slice(0, 200)}`); }
    });

    server.registerTool("get_task_status", {
      title: "Get task status",
      description:
        "Returns live or completed task status with a structured AutomationTree-style steps array (Escrow & Watchdog Lock → CCTP V2 Burn → Circle Iris Attestation → CCTP V2 Mint → Delivery & Auto-Settlement, plus Reactive Failover and Multi-Split legs when present), each with COMPLETED/IN_PROGRESS/PENDING/FAILED status, detail, timestamp and explorer URL. " +
        "While a task is IN_PROGRESS, keep polling this tool every few seconds and summarize each newly COMPLETED step cleanly for the user until status === \"COMPLETED\", then present the final receipt with all explorer links. The same task is visible in the SnowMoon Omni web app history.",
      inputSchema: { taskId: z.string().describe("Numeric escrow task ID, e.g. \"112\".") },
    }, async (args) => {
      try {
        if (!/^\d+$/.test(args.taskId)) return fail("taskId must be a positive integer.");
        const cp = await loadCheckpoint(args.taskId).catch(() => null);
        const task = await deps.chain.getTask(BigInt(args.taskId)).catch(() => null);
        const taskStatus = task ? Number(task.status) : null;
        const steps = buildTaskSteps(cp, taskStatus);
        const status = overallStatus(cp, taskStatus);
        const structured = `\`\`\`json\n${JSON.stringify({ status, taskId: args.taskId, steps }, null, 2)}\n\`\`\`\n\n`;
        const live = status !== "COMPLETED" ? `**Live progress** (status: ${status}) — poll again in a few seconds; summarize each newly COMPLETED step for the user.\n\n` : "";
        return text(`${live}${structured}${stepsMarkdown(steps)}\n\n${receiptMarkdown(args.taskId, cp, taskStatus)}${await reactiveProofMarkdown(args.taskId, cp, deps.proofFor?.(BigInt(args.taskId)))}`);
      } catch (e) { return fail(`Status lookup failed: ${errMsg(e).slice(0, 200)}`); }
    });

    server.registerTool("stop_financial_task", {
      title: "Stop an active financial task",
      description:
        "Halts the Primary Agent mid-execution on an active task, exactly like clicking Stop in the SnowMoon web app. " +
        "The Reactive watchdog on Lasna 5318007 detects the missed heartbeat on-chain and autonomously hands the task to the Backup Agent, " +
        "which finishes delivery from the last verified checkpoint without duplicating any step. Track the failover with get_task_status.",
      inputSchema: { taskId: z.string().describe("Numeric escrow task ID of the running task, e.g. \"112\".") },
    }, async (args) => {
      try {
        if (!/^\d+$/.test(args.taskId)) return fail("taskId must be a positive integer.");
        const taskId = args.taskId;
        const job = [...deps.jobs.values()].find((j) => j.taskId.toString() === taskId);
        if (!job || job.role !== "primary" || !["auditing", "awaiting_source", "submitting"].includes(job.phase)) {
          return fail(job
            ? (job.role === "backup" ? "The Backup Agent already holds this task and is finishing it from the checkpoint — nothing to stop." : `Task is ${job.phase}; nothing to stop.`)
            : "The Primary Agent is not running this task (already finished or never started here).");
        }
        const cp = await loadCheckpoint(taskId).catch(() => null);
        if (cp?.delivery?.verified || job.phase === "submitting") return fail("Too late to stop: delivery is verified and settlement is in progress.");
        if (cp?.wallet) {
          const ownerWallet = await getUserNativeWallet(owner);
          if (ownerWallet && cp.wallet.toLowerCase() !== ownerWallet.address.toLowerCase()) return fail("This task belongs to a different wallet owner.");
        }
        deps.stoppedByUser.add(taskId);
        deps.push("alert", `#${taskId} [MCP Stop] Execution halted by remote MCP client — Primary Agent heartbeats suspended`);
        deps.killPrimary();
        deps.push("reactive", `#${taskId} Reactive watchdog on ${deps.networkLabel} is counting the heartbeat timeout; a miss records a strike and fails over to the Backup Agent`);
        return text(
          `### Stop acknowledged — task #${taskId}

` +
          `The Primary Agent's heartbeats are suspended. The Reactive watchdog on ${deps.networkLabel} is now counting the on-chain heartbeat timeout; ` +
          `when it lapses, the network records a strike and the Backup Agent autonomously resumes from the last verified checkpoint ` +
          `(no step is duplicated — burn/mint state is re-verified on-chain before acting). Poll \`get_task_status\` with taskId **${taskId}** for the failover callback and final receipt.`
        );
      } catch (e) { return fail(`Stop failed: ${errMsg(e).slice(0, 200)}`); }
    });

    server.registerTool("get_reactive_health", {
      title: "Get Reactive watchdog health",
      description: "Live health of the SnowMoonReactive watchdog on Reactive Lasna (5318007): subscriptions, reserve balance, agent strike counts and the last verified callback.",
    }, async () => {
      try {
        const h = await rcHealth(deps.rcNet);
        const md = describeHealth(h);
        const { workerAgentStatus } = await import("./cctp.js");
        const agents = await workerAgentStatus();
        const agentLines = agents.error
          ? `\n\n### Worker Agents\n\nOn-chain status unreadable right now (${agents.error}).`
          : `\n\n### Worker Agents\n\n` +
            `- **Primary** \`${agents.primary.address}\` — ${agents.primary.quarantined ? "**QUARANTINED** on-chain after missed heartbeats. New tasks cannot lock. Revive from the SnowMoon web app (Workforce -> Revive) with the escrow admin wallet." : "active (not quarantined)"}\n` +
            `- **Backup** \`${agents.backup.address}\` — ${agents.backup.quarantined ? "**QUARANTINED** on-chain." : "active (not quarantined)"}`;
        return text(`### Reactive Watchdog (${deps.rcNet === "lasna" ? "Lasna 5318007" : "Reactive 1597"})\n\n${md}${agentLines}`);
      } catch (e) { return fail(`Health check failed: ${errMsg(e).slice(0, 200)}`); }
    });

    // resRef tracks whichever response is currently active in this session; "close" before the tool
    // returns means the client disconnected mid-flight (a normal finish after return is harmless).
    const resRef: { current: express.Response | null; gone: boolean } = { current: res, gone: false };
    res.on("close", () => { if (resRef.current === res) resRef.gone = true; });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        mcpSessions.set(id, { transport, server, owner, lastSeen: Date.now(), resRef });
      },
    });
    transport.onclose = () => {
      for (const [id, sess] of mcpSessions) if (sess.transport === transport) mcpSessions.delete(id);
    };
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      if (!res.headersSent) res.status(400).json({ jsonrpc: "2.0", error: { code: -32600, message: errMsg(e) }, id: null });
    }
  };
}
