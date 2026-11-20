import "dotenv/config";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import cors from "cors";
import { createWalletClient, formatUnits, http, parseUnits, verifyMessage, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import express from "express";
import {
  ChainClient,
  TIER_NAMES,
  TaskStatus,
  loadChainConfig,
  type OnchainTask,
  type Role,
} from "./chainClient.js";
import { EscrowIndexer, loadIndexerConfig } from "./indexer.js";
import { NearAiRouter, intakeGate, loadRouterConfig, type AuditResult } from "./nearAiRouter.js";
import { mergeSpecialistReport, Treasury, type SpecialistResult } from "./treasury.js";
import {
  buildChallenge, decodeB64, encodeB64, settleWithFacilitator, setTokenDomain, tokenMetadataAbi,
  verifyWithFacilitator, type PaymentPayload,
} from "./x402.js";
import { floatPoolAbi } from "./chainClient.js";
import { NETWORK_PROFILE } from "./network.js";
import { discoverExternalSpecialist } from "./erc8004.js";
import { initDb, kvGet, kvKeys, kvSet } from "./db.js";

const PORT = Number(process.env.PORT) || 8787;
const PUBLIC_URL = (process.env.AGENT_PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/+$/, "");
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS) || 3000;
const MIN_AUDIT_SECONDS = Number(process.env.MIN_AUDIT_SECONDS ?? 25);
const SKIP_EXISTING = process.env.SKIP_EXISTING_TASKS === "true";
const REPORT_DIR = path.resolve(process.env.REPORT_DIR || "data/reports");

type Phase = "auditing" | "submitting" | "submitted" | "halted" | "lost" | "failed";

interface Job {
  taskId: bigint;
  role: Role;
  phase: Phase;
  startedAt: number;
  heartbeats: number;
  lastHeartbeatAt: number | null;
  lastHeartbeatTx: string | null;
  submitTx: string | null;
  model: string | null;
  engine: string | null;
  attested: boolean | null;
  error: string | null;
  abort: AbortController;
  timer: NodeJS.Timeout | null;
}

const chain = new ChainClient(loadChainConfig(process.env));
const router = new NearAiRouter(loadRouterConfig(process.env));
const alive: Record<Role, boolean> = { primary: true, backup: true };
const jobs = new Map<string, Job>();
const startedAt = Date.now();
const indexer = new EscrowIndexer(loadIndexerConfig(process.env, chain.escrow, chain.addresses, REPORT_DIR));
const treasury = new Treasury(chain, path.resolve(process.env.DATA_DIR || "data"),
  (process.env.SPECIALIST_URL || `http://127.0.0.1:${PORT}`).replace(/\/+$/, ""), (level, text) => indexer.push(level, text),
  Number(process.env.ESCALATION_TIMEOUT_MS) || 300_000);
let forceSpecialist = process.env.FORCE_SPECIALIST === "true";
const forcedTasks = new Set<string>();
const USDC_ADDRESS = (process.env.USDC_ADDRESS || NETWORK_PROFILE.defaultUsdc) as Address;
const SPECIALIST_PRICE_USDC = process.env.SPECIALIST_PRICE_USDC || (chain.network === "base" ? "0.03" : "0.6");
const SPECIALIST_PRICE = parseUnits(SPECIALIST_PRICE_USDC, 6);
const specialistKey = process.env.SPECIALIST_PRIVATE_KEY;
const specialistAccount = specialistKey ? privateKeyToAccount((specialistKey.startsWith("0x") ? specialistKey : `0x${specialistKey}`) as Hex) : null;
const specialistWallet = specialistAccount
  ? createWalletClient({ account: specialistAccount, chain: chain.chain, transport: http(NETWORK_PROFILE.baseRpcUrl) })
  : null;
const fmt = (v: bigint | string | null) => (v == null ? "?" : formatUnits(BigInt(v), 6));
const agentName = (role: Role) => `${role === "primary" ? "Primary" : "Backup"} Agent ${chain.addresses[role].slice(0, 6)}…${chain.addresses[role].slice(-4)}`;

const log = (role: Role | "system", msg: string) =>
  console.log(`${new Date().toISOString()} [${role}] ${msg}`);
const jobKey = (role: Role, taskId: bigint) => `${role}:${taskId}`;
const errMsg = (e: unknown) => (e instanceof Error ? (e as { shortMessage?: string }).shortMessage ?? e.message : String(e));

function rpcShortMessage(error: unknown): string {
  const seen = new Set<unknown>();
  let current = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const value = current as { shortMessage?: unknown; message?: unknown; cause?: unknown };
    if (typeof value.shortMessage === "string") return value.shortMessage.split("\n")[0] ?? value.shortMessage;
    if (typeof value.message === "string") return value.message.split("\n")[0] ?? value.message;
    current = value.cause;
  }
  return String(error).split("\n")[0] ?? "Unknown RPC error";
}

async function retryStartupRead<T>(method: string, range: string, request: () => Promise<T>): Promise<T> {
  let backoffMs = 1_000;
  for (;;) {
    try {
      return await request();
    } catch (error) {
      const message = rpcShortMessage(error);
      indexer.error = `${method} range ${range}: ${message}`;
      indexer.ready = false;
      log("system", `RPC ${method} range ${range} failed: ${message}; retrying in ${backoffMs}ms`);
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
      backoffMs = Math.min(backoffMs * 2, 30_000);
    }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error("aborted"));
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { clearTimeout(t); reject(new Error("aborted")); }, { once: true });
  });
}

function stopJob(job: Job, phase: Phase, error?: string) {
  if (job.timer) clearInterval(job.timer);
  job.timer = null;
  job.abort.abort();
  job.phase = phase;
  if (error) job.error = error;
}

async function heartbeat(job: Job) {
  if (!alive[job.role] || job.phase !== "auditing") return;
  try {
    const tx = await chain.sendHeartbeat(job.role, job.taskId);
    job.heartbeats++;
    job.lastHeartbeatAt = Date.now();
    job.lastHeartbeatTx = tx;
    log(job.role, `task #${job.taskId} heartbeat ${tx}`);
  } catch (e) {
    const msg = errMsg(e);
    // The escrow rejected us: the task was reassigned or closed. A zombie agent must stop, not retry.
    if (/NotActiveAgent|InvalidStatus/.test(msg)) {
      log(job.role, `task #${job.taskId} no longer ours (${msg}); standing down`);
      indexer.push("warn", `${agentName(job.role)} rejected by escrow on audit #${job.taskId} (${/NotActiveAgent/.test(msg) ? "NotActiveAgent" : "InvalidStatus"}) -> standing down`);
      stopJob(job, "lost", msg);
    } else {
      log(job.role, `task #${job.taskId} heartbeat failed: ${msg}`);
    }
  }
}

async function runJob(role: Role, task: OnchainTask) {
  const key = jobKey(role, task.id);
  const existing = jobs.get(key);
  if (existing && ["auditing", "submitting", "submitted"].includes(existing.phase)) return;

  const job: Job = {
    taskId: task.id, role, phase: "auditing", startedAt: Date.now(), heartbeats: 0, lastHeartbeatAt: null,
    lastHeartbeatTx: null, submitTx: null, model: null, engine: null, attested: null, error: null,
    abort: new AbortController(), timer: null,
  };
  jobs.set(key, job);
  const tier = TIER_NAMES[task.tier] ?? "FAST_SCAN";
  log(role, `task #${task.id} accepted (${tier}, heartbeat every ${task.heartbeatInterval}s)`);
  indexer.push("info", `${agentName(role)} ${role === "backup" ? "reassigned -> " : ""}executing ${router.liveMode ? "NEAR AI" : "local"} job on #${task.id} (${tier} · ${router.modelFor(tier)})`);

  try {
    await heartbeat(job);
    if (job.phase !== "auditing") return;
    const everySec = Math.max(10, Math.floor(Number(task.heartbeatInterval) / 2));
    job.timer = setInterval(() => void heartbeat(job), everySec * 1000);

    const [result] = await Promise.all([
      router.audit({
        taskId: task.id, tier: task.tier, budget: task.budget, target: task.targetCodeOrSpec,
        agentLabel: `${role === "primary" ? "Primary" : "Backup"} agent ${chain.addresses[role]}`,
        signal: job.abort.signal,
        onStep: (level, text) => { if (alive[role] && job.phase === "auditing") indexer.push(level, text); },
      }),
      sleep(MIN_AUDIT_SECONDS * 1000, job.abort.signal),
    ]);
    if (!alive[role] || job.phase !== "auditing") return;
    job.model = result.model;
    job.engine = result.engine;
    job.attested = result.attested;
    indexer.noteExecution(task.id, { engine: result.engine, model: result.model, attested: result.attested });
    let markdown = result.markdown;
    let digest = result.sha256;
    const reason = escalationReason(task.id, result);
    if (reason) {
      const merged = await escalateAndHire(role, task, job, reason, markdown).catch((e) => {
        if (!job.abort.signal.aborted) indexer.push("warn", `#${task.id} escalation failed: ${errMsg(e).slice(0, 180)} -> submitting base deliverable`);
        return null;
      });
      if (!alive[role] || job.phase !== "auditing") return;
      if (merged) {
        markdown = merged;
        digest = createHash("sha256").update(merged).digest("hex");
      }
    }

    await mkdir(REPORT_DIR, { recursive: true });
    await writeFile(path.join(REPORT_DIR, `${task.id}.md`), markdown, "utf8");
    await kvSet(`report:${task.id}`, markdown);
    const uri = `${PUBLIC_URL}/reports/${task.id}#sha256=${digest}`;
    indexer.push("info", `#${task.id} ${result.capability} deliverable hashed (sha256:${digest.slice(0, 12)}…) -> ${agentName(role)} submitting on-chain...`);

    job.phase = "submitting";
    if (job.timer) clearInterval(job.timer);
    job.timer = null;
    job.submitTx = await chain.submitWork(role, task.id, uri);
    job.phase = "submitted";
    log(role, `task #${task.id} submitted via ${result.engine} (${result.model}) ${job.submitTx}`);
  } catch (e) {
    if (job.phase === "halted" || job.phase === "lost") return;
    const msg = errMsg(e);
    const lost = /NotActiveAgent|InvalidStatus/.test(msg);
    stopJob(job, lost ? "lost" : "failed", msg);
    log(role, `task #${task.id} ${lost ? "lost to failover" : "failed"}: ${msg}`);
    indexer.push("warn", `${agentName(role)} ${lost ? "lost audit #" + task.id + " to failover" : "failed audit #" + task.id + ": " + msg.slice(0, 140)}`);
  }
}

/** verifyDeliverable() already ran twice inside the router; a still-failing report, a lost NEAR AI call or the operator switch escalates. */
function escalationReason(id: bigint, result: AuditResult): string | null {
  if (forceSpecialist || forcedTasks.has(id.toString())) return "forced by operator (Force Specialist)";
  if (result.verification && !result.verification.ok) return "verifyDeliverable() failed twice";
  if (router.liveMode && result.engine === "local-fallback") return "low confidence: NEAR AI unavailable, local fallback";
  return null;
}

async function escalateAndHire(role: Role, task: OnchainTask, job: Job, reason: string, base: string): Promise<string | null> {
  const rec = await treasury.escalate(role, task.id, reason, job.abort.signal);
  if (rec.state !== "executed" && rec.state !== "specialist_paid") return null;
  let spec: SpecialistResult | null = null;
  const external = await discoverExternalSpecialist(chain.publicClient).catch(() => null);
  if (external) {
    indexer.push("info", `ERC-8004: agent #${external.agentId} "${external.name}" discovered at ${external.endpoint}`);
    try {
      spec = await treasury.hireSpecialist(role, task.id, { primaryReport: base }, AbortSignal.timeout(20_000), external.endpoint);
    } catch {
      indexer.push("warn", "external specialist unavailable -> built-in x402 specialist");
    }
  } else {
    indexer.push("warn", "external specialist unavailable -> built-in x402 specialist");
  }
  if (!spec) spec = await treasury.hireSpecialist(role, task.id, { primaryReport: base }, job.abort.signal);
  if (!spec) return null;
  indexer.noteSpecialist(task.id, spec.settleTx, spec.amount, spec.model, spec.provider, spec.fallbacks);
  indexer.push("info", `#${task.id} merging specialist review into the deliverable...`);
  return mergeSpecialistReport(base, spec, { reason, escalationTx: rec.escalationTx, principal: rec.principal, fee: rec.fee });
}

/** Starts work on a task if this role is its active agent and the task is still workable. */
async function consider(taskId: bigint) {
  const task = await retryStartupRead("eth_call", `latest (getTask ${taskId})`, () => chain.getTask(taskId));
  if (task.status > TaskStatus.REASSIGNED) return;
  const active = task.status === TaskStatus.REASSIGNED ? task.backupAgent : task.primaryAgent;
  for (const role of ["primary", "backup"] as const) {
    if (active.toLowerCase() !== chain.addresses[role].toLowerCase()) continue;
    if (!alive[role]) {
      log(role, `task #${taskId} ignored: agent is offline`);
      continue;
    }
    void runJob(role, task);
  }
}

async function watch() {
  if (!SKIP_EXISTING) await resumeOpenTasks();
  indexer.onWork = (id) => void consider(id).catch((e) => log("system", `consider #${id} failed: ${errMsg(e)}`));
  log("system", `watching escrow ${chain.escrow}`);
  await indexer.run(POLL_INTERVAL_MS, (m) => log("system", m));
}

async function resumeOpenTasks() {
  const count = await retryStartupRead("eth_call", "latest (taskCount)", () => chain.taskCount());
  const from = count > 25n ? count - 24n : 1n;
  for (let id = from; id <= count; id++) await consider(id);
}

function killPrimary() {
  alive.primary = false;
  for (const job of jobs.values()) {
    if (job.role === "primary" && (job.phase === "auditing" || job.phase === "submitting")) {
      stopJob(job, "halted", "primary agent killed");
    }
  }
  log("primary", "KILLED: heartbeats and audits halted");
  indexer.push("alert", `ALERT: ${agentName("primary")} killed / offline — heartbeats halted`);
}

async function revivePrimary() {
  alive.primary = true;
  log("primary", "revived");
  indexer.push("ok", `${agentName("primary")} revived — back online for new audits`);
  // Pick up tasks that are still assigned to the primary (the escrow rejects anything already reassigned).
  await resumeOpenTasks().catch((e) => log("system", `resume failed: ${errMsg(e)}`));
}

function statusBody() {
  return {
    primaryAlive: alive.primary,
    backupAlive: alive.backup,
    activeTasks: [...jobs.values()]
      .filter((j) => j.phase === "auditing" || j.phase === "submitting")
      .map(serializeJob),
    recentTasks: [...jobs.values()].slice(-20).map(serializeJob),
    agents: chain.addresses,
    agentDetails: Object.fromEntries((["primary", "backup"] as const).map((role) => {
      const address = chain.addresses[role].toLowerCase();
      return [role, {
        address: chain.addresses[role],
        strikes: indexer.agentStrikes()[address] ?? 0,
        quarantined: Boolean(indexer.agentQuarantined()[address]),
      }];
    })),
    escrow: chain.escrow,
    chainId: chain.chain.id,
    network: chain.network,
    networkId: chain.networkId,
    baseExplorer: NETWORK_PROFILE.baseExplorer,
    reactiveExplorer: NETWORK_PROFILE.reactiveExplorer,
    agentStrikes: indexer.agentStrikes(),
    circuitBreaker: indexer.circuitBreaker(),
    ai: router.describe(),
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    forceSpecialist,
    forcedTasks: [...forcedTasks],
    specialist: specialistAccount?.address ?? null,
    floatPool: process.env.FLOAT_POOL_ADDRESS ?? null,
    usdc: USDC_ADDRESS || null,
    treasury: treasury.all().slice(0, 20),
    indexer: { ready: indexer.ready, error: indexer.error, baseBlock: indexer.cursor.toString(), reactiveBlock: indexer.reactiveCursor.toString(), reactiveError: indexer.reactiveError },
  };
}

function serializeJob(j: Job) {
  return {
    taskId: j.taskId.toString(), role: j.role, phase: j.phase, startedAt: j.startedAt, heartbeats: j.heartbeats,
    lastHeartbeatAt: j.lastHeartbeatAt, lastHeartbeatTx: j.lastHeartbeatTx, submitTx: j.submitTx,
    model: j.model, engine: j.engine, attested: j.attested, error: j.error,
  };
}

const app = express();
app.use(cors());
app.use(express.json({ limit: "400kb" }));

// Preflight calls a paid model, so each client IP gets a small budget.
const preflightHits = new Map<string, number[]>();
function preflightAllowed(ip: string): boolean {
  const now = Date.now();
  const hits = (preflightHits.get(ip) ?? []).filter((t) => now - t < 10 * 60_000);
  if (hits.length >= 30) return false;
  hits.push(now);
  preflightHits.set(ip, hits);
  if (preflightHits.size > 5000) preflightHits.clear();
  return true;
}

app.get("/", (_req, res) => { res.json({ service: "snowmoon-omni-agent", ...statusBody() }); });
app.get("/status", (_req, res) => { res.json(statusBody()); });
app.get("/.well-known/agent-registration.json", (_req, res) => {
  const registry = NETWORK_PROFILE.identityRegistry;
  res.json({
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "SnowMoon Omni",
    description: "Autonomous AI Prime Contractor with escrow-enforced payments and Reactive monitoring.",
    image: `${PUBLIC_URL}/agent.png`,
    services: [{ name: "x402-audit", endpoint: `${PUBLIC_URL}/specialist/audit`, version: "2" }],
    x402Support: true,
    active: true,
    registrations: process.env.ERC8004_AGENT_ID
      ? [{ agentId: process.env.ERC8004_AGENT_ID, agentRegistry: `eip155:${chain.chain.id}:${registry}` }]
      : [],
  });
});
app.post("/kill-primary", (_req, res) => { killPrimary(); res.json(statusBody()); });
app.post("/revive-primary", async (_req, res) => { await revivePrimary(); res.json(statusBody()); });
const chatHandler: express.RequestHandler = async (req, res) => {
  const body = (req.body ?? {}) as { capability?: unknown; message?: unknown; history?: unknown };
  const message = typeof body.message === "string" ? body.message : "";
  if (!message.trim()) { res.status(400).json({ error: "message is required" }); return; }
  if (message.length > 300_000) { res.status(413).json({ error: "message too large" }); return; }
  const ip = String(req.headers["x-forwarded-for"] ?? req.socket.remoteAddress ?? "").split(",")[0]!.trim();
  if (!preflightAllowed(ip)) { res.status(429).json({ error: "Chat limit reached (30 per 10 minutes). Try again shortly." }); return; }
  try {
    const history = Array.isArray(body.history)
      ? (body.history as { role?: unknown; content?: unknown }[])
          .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
          .slice(-6)
          .map((m) => ({ role: m.role as "user" | "assistant", content: (m.content as string).slice(-4000) }))
      : [];
    const result = await router.routeChat({
      message,
      capability: typeof body.capability === "string" ? body.capability : undefined,
      target: typeof (body as { target?: unknown }).target === "string" ? (body as { target: string }).target : undefined,
      chain: typeof (body as { chain?: unknown }).chain === "string" ? (body as { chain: string }).chain : undefined,
      budget: typeof (body as { budget?: unknown }).budget === "string" ? (body as { budget: string }).budget : undefined,
      history,
    });
    // Belt-and-suspenders: no path may surface a lock card with missing fields.
    if (result.intent === "ACTIONABLE_TASK" && result.task) {
      const gate = intakeGate({ message, capability: result.task.capability, chain: typeof (body as { chain?: unknown }).chain === "string" ? (body as { chain: string }).chain : undefined, budget: typeof (body as { budget?: unknown }).budget === "string" ? (body as { budget: string }).budget : undefined, target: typeof (body as { target?: unknown }).target === "string" ? (body as { target: string }).target : undefined }, result.task.capability);
      if (gate.missing.length) {
        Object.assign(result, { intent: "INCOMPLETE", missing: gate.missing, fields: gate.fields });
      }
    }
    indexer.push("info", `Chat route · ${result.intent} via ${result.router.provider} ${result.router.model}`);
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: errMsg(e) });
  }
};
app.post("/chat", chatHandler);
app.post("/preflight", chatHandler);
function setForceMode(req: express.Request, res: express.Response) {
  const body = (req.body ?? {}) as { enabled?: unknown; taskId?: unknown };
  if (typeof body.enabled === "boolean") forceSpecialist = body.enabled;
  if (body.taskId != null && /^\d+$/.test(String(body.taskId))) forcedTasks.add(String(body.taskId));
  indexer.push("warn", `Operator: Force Specialist ${forceSpecialist || body.taskId != null ? "ARMED" : "disarmed"}${body.taskId != null ? ` for #${body.taskId}` : ""} -> deliverables escalate via Reactive -> FloatPool -> x402 specialist`);
  res.json(statusBody());
}
app.post("/force-specialist", setForceMode);
app.post("/demo/escalate", async (req, res) => {
  const body = (req.body ?? {}) as { taskId?: unknown };
  if (body.taskId == null) {
    forceSpecialist = !forceSpecialist;
    indexer.push("warn", `Operator: Force Specialist ${forceSpecialist ? "ARMED" : "disarmed"}`);
    res.json(statusBody());
    return;
  }
  if (!/^\d+$/.test(String(body.taskId))) { res.status(400).json({ error: "invalid taskId" }); return; }
  const taskId = BigInt(String(body.taskId));
  if (forcedTasks.has(taskId.toString())) { res.json({ ...statusBody(), escalated: true }); return; }
  const task = await chain.getTask(taskId).catch(() => null);
  if (!task || task.status > TaskStatus.REASSIGNED) { res.status(409).json({ error: "task is not active" }); return; }
  const role = task.status === TaskStatus.REASSIGNED ? "backup" : "primary";
  if (await chain.isEscalated(taskId)) { forcedTasks.add(taskId.toString()); res.json({ ...statusBody(), escalated: true }); return; }
  forcedTasks.add(taskId.toString());
  void treasury.escalate(role, taskId, "forced by operator").then((record) => {
    indexer.push(record.state === "executed" ? "ok" : "warn", `Operator escalation #${taskId}: ${record.state}`);
  }).catch((e) => {
    forcedTasks.delete(taskId.toString());
    indexer.push("warn", `Operator escalation #${taskId} failed: ${errMsg(e)}`);
  });
  indexer.push("warn", `Operator triggered escalation for #${taskId} via treasury`);
  res.json({ ...statusBody(), escalated: true });
});

const settledNonces = new Map<string, SpecialistResult>();
const pendingNonces = new Set<string>();
/** x402 seller: fixed micro-price, paid in USDC via EIP-3009. */
app.post("/specialist/audit", async (req, res) => {
  if (!specialistAccount || !specialistWallet || !/^0x[0-9a-fA-F]{40}$/.test(USDC_ADDRESS)) {
    res.status(503).json({ error: "specialist not configured" });
    return;
  }
  let taskId: bigint;
  try { taskId = BigInt(String((req.body as { taskId?: unknown })?.taskId)); } catch { res.status(400).json({ error: "taskId required" }); return; }
  const task = await chain.getTask(taskId).catch(() => null);
  if (!task || task.client === "0x0000000000000000000000000000000000000000") { res.status(404).json({ error: "unknown task" }); return; }
  const price = SPECIALIST_PRICE;
  const challenge = buildChallenge({ payTo: specialistAccount.address, amount: price, asset: USDC_ADDRESS, description: `SnowMoon deep-reasoning specialist review · task #${taskId}` });
  const accept = challenge.accepts[0]!;
  const header = req.header("payment-signature") || req.header("x-payment");
  const payment = header ? decodeB64<PaymentPayload>(header) : null;
  const bad = !header ? "PAYMENT-SIGNATURE or X-PAYMENT header is required"
    : !payment ? "malformed payment payload" : await verifyWithFacilitator(payment, accept);
  if (bad || !payment) {
    res.setHeader("payment-required", encodeB64(challenge));
    res.status(402).json({ ...challenge, x402Version: 1, error: bad });
    return;
  }
  const nonce = payment.payload.authorization.nonce;
  const done = settledNonces.get(nonce);
  if (done) { res.json(done); return; }
  if (pendingNonces.has(nonce)) { res.status(409).json({ error: "payment already in flight" }); return; }
  pendingNonces.add(nonce);
  try {
    const from = payment.payload.authorization.from;
    indexer.push("info", `x402 specialist ${specialistAccount.address.slice(0, 6)}…${specialistAccount.address.slice(-4)}: authorization from ${from.slice(0, 6)}…${from.slice(-4)} verified -> settling ${fmt(price)} USDC via self-facilitator...`);
    const settleTx = await settleWithFacilitator(specialistWallet, chain.publicClient as never, USDC_ADDRESS, payment, accept);
    const review = await router.specialistReview({
      taskId, tier: 2, budget: task.budget, target: task.targetCodeOrSpec, agentLabel: `x402 Specialist ${specialistAccount.address}`,
      primaryReport: typeof req.body?.primaryReport === "string" ? req.body.primaryReport.slice(0, 60_000) : "",
      onStep: (level, text) => indexer.push(level, `[specialist] ${text}`),
    });
    const out: SpecialistResult = {
      markdown: review.markdown, model: review.model, provider: review.provider, fallbacks: review.fallbacks,
      settleTx, payTo: specialistAccount.address, amount: price.toString(),
    };
    settledNonces.set(nonce, out);
    const paymentResponse = encodeB64({ x402Version: payment.x402Version, success: true, transaction: settleTx });
    res.setHeader("payment-response", paymentResponse);
    res.setHeader("x-payment-response", paymentResponse);
    res.json(out);
  } catch (e) {
    res.status(502).json({ error: errMsg(e).slice(0, 300) });
  } finally {
    pendingNonces.delete(nonce);
  }
});

app.get("/float", async (_req, res) => {
  const pool = process.env.FLOAT_POOL_ADDRESS as Address | undefined;
  if (!pool) { res.status(503).json({ error: "FLOAT_POOL_ADDRESS not set" }); return; }
  try {
    const read = (functionName: string, args: unknown[] = []) =>
      chain.publicClient.readContract({ address: pool, abi: floatPoolAbi, functionName, args } as never) as Promise<unknown>;
    const [totalAssets, totalOutstanding, idle, reserve, totalWrittenOff, maxAdvance, maxTotalExposure, paused, tripped] = await Promise.all(
      ["totalAssets", "totalOutstanding", "idle", "reserve", "totalWrittenOff", "maxAdvance", "maxTotalExposure", "paused", "circuitBreakerTripped"].map((f) => read(f)));
    const agents = await Promise.all((["primary", "backup"] as const).map(async (role) => {
      const a = chain.addresses[role];
      const [rate, accepted, writtenOff] = await Promise.all([read("advanceRate", [a]), read("acceptedTasks", [a]), read("writtenOffTasks", [a])]);
      return { role, address: a, rateBps: Number(rate), accepted: Number(accepted), writtenOff: Number(writtenOff) };
    }));
    const str = (v: unknown) => (v as bigint).toString();
    res.json({
      pool, usdc: USDC_ADDRESS, escrow: chain.escrow,
      totalAssets: str(totalAssets), totalOutstanding: str(totalOutstanding), idle: str(idle), reserve: str(reserve),
      totalWrittenOff: str(totalWrittenOff), maxAdvance: str(maxAdvance), maxTotalExposure: str(maxTotalExposure),
      paused: Boolean(paused), circuitBreakerTripped: Boolean(tripped), agents, specialist: specialistAccount?.address ?? null,
      forceSpecialist, ...indexer.floatData(), treasury: treasury.all(),
    });
  } catch (e) {
    res.status(502).json({ error: errMsg(e).slice(0, 200) });
  }
});
app.get("/capabilities", (_req, res) => { res.json(router.describe().capabilities); });
app.get("/logs", (req, res) => { res.json(indexer.linesAfter(Number(req.query.after) || 0)); });
app.get("/proof", (_req, res) => { res.json({ ready: indexer.ready, proofs: indexer.allProofs() }); });
app.get("/proof/:taskId", (req, res) => {
  if (!/^\d+$/.test(req.params.taskId)) { res.status(400).json({ error: "invalid task id" }); return; }
  res.json({ ready: indexer.ready, ...indexer.proof(BigInt(req.params.taskId)) });
});
const SETTLED_STATUSES = new Set([4, 5]);
const reportPath = (id: string) => path.join(REPORT_DIR, `${id}.md`);
const disputePath = (id: string) => path.join(REPORT_DIR, `${id}.dispute.json`);
const disputeMessage = (id: string, reason: string) => `SnowMoon Omni: reject delivery of task #${id}\nReason: ${reason || "none"}`;

async function loadReport(id: string): Promise<string | null> {
  try { return await readFile(reportPath(id), "utf8"); } catch { /* fall through to the database */ }
  const md = await kvGet(`report:${id}`);
  if (md === null) return null;
  await mkdir(REPORT_DIR, { recursive: true }).catch(() => {});
  await writeFile(reportPath(id), md, "utf8").catch(() => {});
  return md;
}

async function loadDispute(id: string): Promise<Record<string, unknown> | null> {
  const text = await readFile(disputePath(id), "utf8").catch(async () => kvGet(`dispute:${id}`));
  if (!text) return null;
  try { return JSON.parse(text) as Record<string, unknown>; } catch { return null; }
}

function reportSection(md: string, title: RegExp): string {
  const out: string[] = [];
  let on = false;
  for (const line of md.split("\n")) {
    if (/^##\s/.test(line)) {
      if (on) break;
      on = title.test(line);
      continue;
    }
    if (on) out.push(line);
  }
  return out.join("\n").trim();
}

/** Teaser shown before settlement: summary, severity counts and the first finding, never the remediation code. */
function buildPreview(md: string) {
  const severity = { critical: 0, high: 0, medium: 0, low: 0 };
  const findings: { severity: string; title: string; index: number }[] = [];
  for (const m of md.matchAll(/^###\s+\d+\.\s*\[(CRITICAL|HIGH|MEDIUM|LOW|INFO|GAS)\]\s*(.+)$/gim)) {
    const level = m[1]!.toLowerCase();
    if (level in severity) severity[level as keyof typeof severity]++;
    findings.push({ severity: m[1]!.toUpperCase(), title: m[2]!.trim(), index: m.index! });
  }
  let firstFinding: { severity: string; title: string; snippet: string } | null = null;
  const first = findings[0];
  if (first) {
    const body: string[] = [];
    for (const line of md.slice(first.index).split("\n").slice(1)) {
      if (/^#{2,3}\s/.test(line) || /^```/.test(line) || /(concrete fix|remediation|patched|recommended fix|\bfix\b\s*:)/i.test(line)) break;
      body.push(line);
    }
    firstFinding = { severity: first.severity, title: first.title, snippet: body.join("\n").trim().slice(0, 600) };
  }
  const lockedSections = [...md.matchAll(/^##\s+(.+)$/gm)].map((m) => m[1]!.trim()).filter((h) => !/executive summary/i.test(h));
  return { summary: reportSection(md, /executive summary/i).slice(0, 1200), severity, findingCount: findings.length, firstFinding, lockedSections, words: md.split(/\s+/).length };
}

async function taskStatus(id: string): Promise<number | null> {
  try { return Number((await chain.getTask(BigInt(id))).status); } catch { return null; }
}

app.get("/reports/:taskId/preview", async (req, res) => {
  const id = req.params.taskId;
  if (!/^\d+$/.test(id)) { res.status(400).json({ error: "invalid task id" }); return; }
  let markdown: string;
  const found = await loadReport(id);
  if (found === null) { res.status(404).json({ error: "report not found" }); return; }
  markdown = found;
  const status = await taskStatus(id);
  const dispute = await loadDispute(id);
  res.json({
    taskId: id, status, unlocked: status !== null && SETTLED_STATUSES.has(status),
    sha256: createHash("sha256").update(markdown).digest("hex"), dispute, ...buildPreview(markdown),
  });
});

app.get("/reports/:taskId", async (req, res) => {
  const id = req.params.taskId;
  if (!/^\d+$/.test(id)) { res.status(400).json({ error: "invalid task id" }); return; }
  const status = await taskStatus(id);
  if (status === null) { res.status(503).json({ error: "could not read the task status on-chain" }); return; }
  if (!SETTLED_STATUSES.has(status)) {
    res.status(403).json({ error: "locked", message: "Accept & Settle on-chain to unlock the full report", preview: `/reports/${id}/preview` });
    return;
  }
  const markdown = await loadReport(id);
  if (markdown === null) { res.status(404).json({ error: "report not found" }); return; }
  res.type("text/markdown; charset=utf-8").send(markdown);
});

app.post("/reports/:taskId/dispute", async (req, res) => {
  const id = req.params.taskId;
  if (!/^\d+$/.test(id)) { res.status(400).json({ error: "invalid task id" }); return; }
  const { signature, reason } = (req.body ?? {}) as { signature?: unknown; reason?: unknown };
  if (typeof signature !== "string" || !/^0x[0-9a-fA-F]+$/.test(signature)) { res.status(400).json({ error: "signature required" }); return; }
  const task = await chain.getTask(BigInt(id)).catch(() => null);
  if (!task) { res.status(503).json({ error: "could not read the task on-chain" }); return; }
  if (Number(task.status) !== 3) { res.status(409).json({ error: "only a delivered, unsettled task can be rejected" }); return; }
  const text = typeof reason === "string" ? reason.trim().slice(0, 500) : "";
  const valid = await verifyMessage({ address: task.client, message: disputeMessage(id, text), signature: signature as Hex }).catch(() => false);
  if (!valid) { res.status(401).json({ error: "signature does not match the task client" }); return; }
  const record = { taskId: id, client: task.client, reason: text, signature, at: new Date().toISOString() };
  await mkdir(REPORT_DIR, { recursive: true });
  const disputeJson = JSON.stringify(record, null, 2);
  await writeFile(disputePath(id), disputeJson);
  await kvSet(`dispute:${id}`, disputeJson);
  indexer.push("warn", `Audit #${id} rejected by the client: signed dispute recorded (${task.client.slice(0, 6)}…${task.client.slice(-4)})`);
  res.json(record);
});

async function main() {
  const dbOn = await initDb().catch((e) => { console.error(`database init failed: ${errMsg(e)}`); return false; });
  if (dbOn) {
    await mkdir(REPORT_DIR, { recursive: true }).catch(() => {});
    let restored = 0;
    for (const key of await kvKeys("report:")) {
      const body = await kvGet(key);
      if (body !== null) { await writeFile(reportPath(key.slice("report:".length)), body, "utf8").catch(() => {}); restored++; }
    }
    for (const key of await kvKeys("dispute:")) {
      const body = await kvGet(key);
      if (body !== null) { await writeFile(disputePath(key.slice("dispute:".length)), body, "utf8").catch(() => {}); restored++; }
    }
    log("system", `database: persistent report store connected (${restored} record(s) restored)`);
  }
  app.listen(PORT, () => {
    log("system", `HTTP on :${PORT} | primary ${chain.addresses.primary} | backup ${chain.addresses.backup}`);
    log("system", `AI engine: ${router.liveMode ? "NEAR AI" : "deterministic local fallback (no NEAR_AI_API_KEY)"}`);
    indexer.push("info", `snowmoon@omni worker online · ${agentName("primary")} · ${agentName("backup")} · ${router.liveMode ? "NEAR AI Cloud" : "local auditor"}`);
  });
  const chainId = await retryStartupRead("eth_chainId", "latest", () => chain.publicClient.getChainId());
  if (chainId !== chain.chain.id) throw new Error(`RPC chainId ${chainId} does not match expected ${chain.chain.id}`);
  if (NETWORK_PROFILE.name === "base" && USDC_ADDRESS.toLowerCase() !== NETWORK_PROFILE.defaultUsdc.toLowerCase()) {
    throw new Error("USDC_ADDRESS must match Base mainnet USDC");
  }
  if (USDC_ADDRESS) {
    const name = await retryStartupRead("eth_call", "latest (USDC name)", () => chain.publicClient.readContract({ address: USDC_ADDRESS, abi: tokenMetadataAbi, functionName: "name" }));
    const version = await retryStartupRead("eth_call", "latest (USDC version)", () => chain.publicClient.readContract({ address: USDC_ADDRESS, abi: tokenMetadataAbi, functionName: "version" }));
    setTokenDomain(name, version);
  }
  await treasury.load();
  for (const r of treasury.all()) {
    if (r.specialistTx && r.specialistPrice) {
      indexer.noteSpecialist(BigInt(r.taskId), r.specialistTx, r.specialistPrice, r.specialistModel, r.specialistProvider, r.specialistFallbacks);
    }
  }
  await watch();
}

main().catch((e) => {
  console.error(`fatal: ${errMsg(e)}`);
  process.exit(1);
});
