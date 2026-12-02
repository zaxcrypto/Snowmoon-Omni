import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { createPublicClient, decodeErrorResult, defineChain, fallback, formatUnits, http, numberToHex, parseAbi, type Address, type Hex } from "viem";
import { explainError, traceOriginEvent, traceReactiveTx, type McpTrace, type RnkNetwork } from "./reactiveMcp.js";
import { NETWORK_PROFILE } from "./network.js";
import { kvGet, kvSet } from "./db.js";
import { escrowAbi } from "./chainClient.js";
import { parseCctpSpec } from "./cctp.js";

/** Every SnowMoonEscrow event, so one poller can drive the workers, the proof ledger and the live terminal. */
const escrowEvents = parseAbi([
  "event TaskCreated(uint256 indexed taskId, address indexed client, address indexed primaryAgent, address backupAgent, uint256 budget, uint8 tier, uint256 heartbeatInterval, uint256 executionDeadline, uint256 reviewDuration, uint256 createdAt)",
  "event AgentHeartbeat(uint256 indexed taskId, address indexed agent, uint256 timestamp)",
  "event TaskReassigned(uint256 indexed taskId, address indexed backupAgent, uint256 timestamp)",
  "event WorkSubmitted(uint256 indexed taskId, address indexed agent, uint256 reviewDeadline, string auditReportURI)",
  "event TaskCompleted(uint256 indexed taskId, address indexed recipient, uint256 amount, bool autoReleased)",
  "event TaskRefunded(uint256 indexed taskId, address indexed client, uint256 amount)",
  "event HeartbeatTick(uint256 timestamp)",
  "event CallbackSkipped(uint256 indexed taskId, bytes4 indexed callback, uint8 status)",
  "event EscalationRequested(uint256 indexed taskId, address indexed requester, uint256 timestamp, string reason)",
  "event AgentQuarantined(address indexed agent, uint256 strikes)",
  "event AgentRevived(address indexed agent)",
  "event EscalationApproved(uint256 indexed taskId, address indexed agent, uint256 principal)",
  "event EscalationDeclined(uint256 indexed taskId, bytes reason)",
  "event AdvanceSettled(uint256 indexed taskId, uint256 advanceRepaid, uint256 agentNet)",
]);
const poolEvents = parseAbi([
  "event AdvanceIssued(uint256 indexed taskId, address indexed agent, uint256 principal, uint256 fee, uint16 rateBps)",
  "event AdvanceRepaid(uint256 indexed taskId, uint256 principal, uint256 fee, uint256 toReserve)",
  "event AdvanceWrittenOff(uint256 indexed taskId, uint256 reserveUsed, uint256 socialized)",
  "event RateChanged(address indexed agent, uint16 newRateBps)",
  "event Deposited(address indexed lp, uint256 assets, uint256 shares)",
  "event CircuitBreakerTripped(uint256 escalationsInWindow)",
  "event CircuitBreakerReset()",
  "event AdvancePauseChanged(bool paused)",
]);
const allEvents = [...escrowEvents, ...poolEvents];
const reactiveEvents = parseAbi([
  "event CallbackDispatched(uint256 indexed taskId, uint8 indexed kind, uint256 originChainId, uint256 originTxHash)",
  "event StrikeRecorded(address indexed agent, uint256 strikes, uint256 indexed taskId)",
  "event AgentQuarantined(address indexed agent, uint256 strikes)",
  "event CircuitBreakerDispatched(uint256 escalationsInWindow)",
  "event EscalationSuppressed(uint256 indexed taskId)",
]);
const reactiveStatusAbi = parseAbi(["function agentStrikes(address agent) view returns (uint256)"]);

export type LoopKind = "failover" | "autoRelease" | "refund" | "escalation";
const KINDS: LoopKind[] = ["failover", "autoRelease", "refund", "escalation"];
export type LineLevel = "info" | "ok" | "warn" | "alert" | "reactive";
export interface TerminalLine { seq: number; ts: number; level: LineLevel; text: string }
export interface ProofLoop { kind: LoopKind; originTx?: Hex; reactiveTx?: Hex; callbackTx?: Hex; originChainId?: number }
export interface PrimaryExecution { engine: string; model: string; attested: boolean }
export interface SpecialistFallback { model: string; reason: string }
export interface EscalationProof {
  reason?: string; requestTx?: Hex; advanceTx?: Hex; agent?: string; principal?: string; fee?: string; declined?: boolean;
  specialistTx?: Hex; specialistAmount?: string; repaid?: string; agentNet?: string; repayTx?: Hex;
  specialistModel?: string; specialistProvider?: string; specialistFallbacks?: SpecialistFallback[];
}
export interface FloatAdvance {
  taskId: string; agent: string; principal: string; fee: string; rateBps: number; status: "open" | "repaid" | "written_off";
  issuedTx: Hex; closedTx?: Hex; block: string;
}
export interface Proof {
  escalation?: EscalationProof;
  execution?: PrimaryExecution;
  createdTx?: Hex; submittedTx?: Hex; settledTx?: Hex; heartbeats: number; heartbeatTxs?: Hex[]; loops: ProofLoop[]; reactiveLookupFailed: boolean;
  mcp?: McpTrace[];
}
interface TaskRecord {
  escalation?: EscalationProof;
  execution?: PrimaryExecution;
  createdTx?: Hex; submittedTx?: Hex; settledTx?: Hex; heartbeats: number; heartbeatTxs?: Hex[]; mcp?: McpTrace[];
  callbacks: Partial<Record<LoopKind, Hex>>; dispatched: Partial<Record<LoopKind, { originTx: Hex; reactiveTx: Hex; originChainId?: number }>>;
}

export interface IndexerConfig {
  escrow: Address; logRpcUrl: string; deployBlock: bigint; blockRange: bigint;
  reactive?: Address; floatPool?: Address; reactiveRpcUrl: string; reactiveDeployBlock: bigint; reportDir: string;
  agents: { primary: Address; backup: Address };
}

export function loadIndexerConfig(env: NodeJS.ProcessEnv, escrow: Address, agents: IndexerConfig["agents"], reportDir: string): IndexerConfig {
  const reactive = env.REACTIVE_ADDRESS && /^0x[0-9a-fA-F]{40}$/.test(env.REACTIVE_ADDRESS) ? (env.REACTIVE_ADDRESS as Address) : undefined;
  return {
    escrow, agents, reportDir, reactive,
    floatPool: env.FLOAT_POOL_ADDRESS && /^0x[0-9a-fA-F]{40}$/.test(env.FLOAT_POOL_ADDRESS) ? (env.FLOAT_POOL_ADDRESS as Address) : undefined,
    logRpcUrl: env.LOG_RPC_URL || NETWORK_PROFILE.baseRpcUrl,
    blockRange: BigInt(env.LOG_BLOCK_RANGE || 2000),
    deployBlock: BigInt(env.ESCROW_DEPLOY_BLOCK || 0),
    reactiveRpcUrl: NETWORK_PROFILE.reactiveRpcUrl,
    reactiveDeployBlock: BigInt(env.REACTIVE_DEPLOY_BLOCK || 0),
  };
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const usdc = (v: bigint) => formatUnits(v, 6);

function rpcErrorMessage(error: unknown): string {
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

const poolErrors = parseAbi([
  "error AdvanceTooLarge()", "error AdvancesPaused()", "error AgentNotAllowed()", "error CapExceeded()", "error CapNotSet()",
  "error DuplicateAdvance()", "error ExposureCapExceeded()", "error InsufficientLiquidity()", "error NotEscrow()", "error PoolWipedOut()",
  "error ZeroAddress()", "error ZeroAmount()",
]);
const RNK_NET: RnkNetwork = NETWORK_PROFILE.name === "base" ? "mainnet" : "lasna";

export class EscrowIndexer {
  private readonly base;
  private readonly lasna;
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly taskLabels = new Map<string, string>();
  private readonly lines: TerminalLine[] = [];
  private seq = 0;
  cursor = 0n;
  reactiveCursor = 0n;
  reactiveError: string | null = null;
  error: string | null = null;
  ready = false;
  readonly rateHistory: { agent: string; bps: number; tx: Hex; block: string }[] = [];
  readonly advances = new Map<string, FloatAdvance>();
  readonly deposits: { lp: string; assets: string; tx: Hex }[] = [];
  private readonly strikes = new Map<string, number>();
  private readonly quarantined = new Set<string>();
  private breakerTripped = false;
  private advancesPaused = false;
  onWork: (taskId: bigint) => void = () => {};
  /** Fires once after the backfill, so tasks created while catching up still get picked up. */
  onSynced: () => void = () => {};

  constructor(private readonly cfg: IndexerConfig) {
    const baseUrls = [cfg.logRpcUrl, ...NETWORK_PROFILE.baseRpcFallbackUrls.filter((u) => u !== cfg.logRpcUrl)];
    this.base = createPublicClient({ chain: NETWORK_PROFILE.chain, transport: fallback(baseUrls.map((u) => http(u, { retryCount: 2, timeout: 15_000 })), { rank: false }) });
    const lasna = defineChain({
      id: NETWORK_PROFILE.reactiveChainId,
      name: NETWORK_PROFILE.name === "base" ? "Reactive Mainnet" : "Reactive Lasna",
      nativeCurrency: { name: "REACT", symbol: "REACT", decimals: 18 },
      rpcUrls: { default: { http: [cfg.reactiveRpcUrl] } },
    });
    this.lasna = createPublicClient({ chain: lasna, transport: http(cfg.reactiveRpcUrl, { retryCount: 3, timeout: 20_000 }) });
    this.baseChainId = NETWORK_PROFILE.chainId;
    this.rnkChainId = NETWORK_PROFILE.reactiveChainId;
  }

  private readonly baseChainId: number;
  private restoredReactiveCursor?: bigint;
  private readonly rnkChainId: number;

  private async taskLabel(id: bigint): Promise<string> {
    const key = id.toString();
    const cached = this.taskLabels.get(key);
    if (cached) return cached;
    let label = "Audit";
    try {
      const task = await this.base.readContract({ address: this.cfg.escrow, abi: escrowAbi, functionName: "getTask", args: [id] });
      const spec = parseCctpSpec(task.targetCodeOrSpec);
      if (spec) label = spec.mode === "DIRECT_TRANSFER" ? "Direct Transfer" : "Cross-Chain Bridge";
    } catch { /* leave unknown tasks as audits */ }
    this.taskLabels.set(key, label);
    return label;
  }

  agentStrikes() { return Object.fromEntries(this.strikes); }
  agentQuarantined() { return Object.fromEntries([...this.quarantined].map((a) => [a, true])); }
  circuitBreaker() { return { tripped: this.breakerTripped, paused: this.advancesPaused }; }

  async readReactiveAgentStrikes(agent: Address): Promise<number | null> {
    if (!this.cfg.reactive) return null;
    const strikes = await this.lasna.readContract({
      address: this.cfg.reactive,
      abi: reactiveStatusAbi,
      functionName: "agentStrikes",
      args: [agent],
    });
    return Number(strikes);
  }

  push(level: LineLevel, text: string) {
    this.lines.push({ seq: ++this.seq, ts: Date.now(), level, text });
    if (this.lines.length > 400) this.lines.splice(0, this.lines.length - 400);
  }

  /** Stream an official Reactive MCP diagnostic into the terminal and the task's proof ledger. */
  mcpTrace(id: bigint | undefined, label: string, run: () => Promise<McpTrace>) {
    void run().then((t) => {
      const trace: McpTrace = { ...t, label };
      if (id !== undefined) { const r = this.rec(id); r.mcp = [...(r.mcp ?? []), trace].slice(-12); }
      this.push(/OK|REACTED|DELIVERED/.test(t.verdict) ? "reactive" : "warn",
        `Reactive MCP · ${t.tool}${id !== undefined ? ` #${id}` : ""} (${label}): ${t.verdict} — ${t.summary}`);
    }).catch((e) => this.push("warn", `Reactive MCP ${label} trace unavailable: ${String(e instanceof Error ? e.message : e)}`));
  }

  linesAfter(after: number): { lines: TerminalLine[]; lastSeq: number } {
    return { lines: this.lines.filter((l) => l.seq > after), lastSeq: this.seq };
  }

  private rec(id: bigint): TaskRecord {
    const k = id.toString();
    let r = this.tasks.get(k);
    if (!r) this.tasks.set(k, (r = { heartbeats: 0, heartbeatTxs: [], callbacks: {}, dispatched: {} }));
    this.persistDirty = true;
    return r;
  }

  private role(agent: string) {
    const a = agent.toLowerCase();
    return a === this.cfg.agents.primary.toLowerCase() ? "Primary Agent" : a === this.cfg.agents.backup.toLowerCase() ? "Backup Agent" : "Agent";
  }

  private persistDirty = false;

  private static bigintReplacer(_key: string, value: unknown) {
    return typeof value === "bigint" ? `${value.toString()}n` : value;
  }

  /** Indexer state is persisted in Postgres so a redeploy never wipes the proof ledger:
   *  without it every restart meant re-scanning millions of blocks in 200-block chunks
   *  (hours of missing proofs). Restore-first, then backfill only the gap. */
  private async restorePersisted(log: (m: string) => void): Promise<{ baseCursor?: bigint; reactiveCursor?: bigint }> {
    try {
      const raw = await kvGet("idx:v1:state");
      if (!raw) return {};
      const parsed = JSON.parse(raw) as { tasks?: Record<string, TaskRecord>; cursor?: string; reactiveCursor?: string };
      let restored = 0;
      for (const [id, rec] of Object.entries(parsed.tasks ?? {})) {
        if (!this.tasks.has(id)) { this.tasks.set(id, rec as TaskRecord); restored++; }
      }
      const out: { baseCursor?: bigint; reactiveCursor?: bigint } = {};
      if (parsed.cursor) out.baseCursor = BigInt(parsed.cursor.replace(/n$/, ""));
      if (parsed.reactiveCursor) out.reactiveCursor = BigInt(parsed.reactiveCursor.replace(/n$/, ""));
      if (restored) log(`indexer state restored from database: ${restored} task record(s), backfill only covers the gap`);
      return out;
    } catch (e) {
      log(`indexer restore skipped: ${e instanceof Error ? e.message : e}`);
      return {};
    }
  }

  private async persistNow() {
    if (!this.persistDirty) return;
    this.persistDirty = false;
    try {
      const tasks: Record<string, TaskRecord> = {};
      for (const [id, rec] of this.tasks) tasks[id] = rec;
      await kvSet("idx:v1:state", JSON.stringify({ tasks, cursor: this.cursor.toString(), reactiveCursor: this.reactiveCursor.toString() }, EscrowIndexer.bigintReplacer));
    } catch { /* persistence is best-effort; the chain is the real source of truth */ }
  }

  proof(id: bigint): Proof {
    const r = this.tasks.get(id.toString());
    const proof: Proof = { heartbeats: r?.heartbeats ?? 0, heartbeatTxs: r?.heartbeatTxs, loops: [], reactiveLookupFailed: !!this.reactiveError,
      escalation: r?.escalation, execution: r?.execution, mcp: r?.mcp, createdTx: r?.createdTx, submittedTx: r?.submittedTx, settledTx: r?.settledTx };
    for (const kind of KINDS) {
      const d = r?.dispatched[kind];
      const cb = r?.callbacks[kind];
      if (!d && !cb) continue;
      let originTx = d?.originTx;
      let originChainId = d?.originChainId;
      if (originTx && originChainId === this.rnkChainId && kind === "autoRelease" && r?.submittedTx) {
        originTx = r.submittedTx;
        originChainId = this.baseChainId;
      }
      proof.loops.push({ kind, originTx, reactiveTx: d?.reactiveTx, callbackTx: cb, originChainId });
    }
    return proof;
  }

  noteExecution(id: bigint, execution: PrimaryExecution) {
    this.rec(id).execution = execution;
  }

  noteSettlement(id: bigint, tx: Hex) {
    this.rec(id).settledTx = tx;
  }

  noteSpecialist(id: bigint, tx: Hex, amount: string, model?: string, provider?: string, fallbacks: SpecialistFallback[] = []) {
    const r = this.rec(id);
    r.escalation = {
      ...r.escalation,
      specialistTx: tx,
      specialistAmount: amount,
      specialistModel: model,
      specialistProvider: provider,
      specialistFallbacks: fallbacks,
    };
  }

  floatData() {
    return { rateHistory: this.rateHistory.slice(-100), advances: [...this.advances.values()].reverse(), deposits: this.deposits };
  }

  allProofs(): Record<string, Proof> {
    return Object.fromEntries([...this.tasks.keys()].map((k) => [k, this.proof(BigInt(k))]));
  }

  private async verifyReport(taskId: bigint, uri: string): Promise<boolean | null> {
    const want = /#sha256=([0-9a-f]{64})/i.exec(uri)?.[1];
    if (!want) return null;
    try {
      const md = await readFile(path.join(this.cfg.reportDir, `${taskId}.md`), "utf8");
      return createHash("sha256").update(md).digest("hex") === want.toLowerCase();
    } catch {
      return null;
    }
  }

  private async scanEscrow(from: bigint, to: bigint, live: boolean) {
    const address = this.cfg.floatPool ? [this.cfg.escrow, this.cfg.floatPool] : this.cfg.escrow;
    const logs = await this.base.getContractEvents({ address, abi: allEvents, fromBlock: from, toBlock: to });
    for (const log of logs) {
      const a = (log.args ?? {}) as Record<string, unknown>;
      const id = a.taskId as bigint | undefined;
      const tx = log.transactionHash as Hex;
      const r = id !== undefined ? this.rec(id) : undefined;
      switch (log.eventName) {
        case "TaskCreated":
          r!.createdTx = tx;
          if (live) {
            const label = await this.taskLabel(id!);
            this.push("info", label === "Audit"
              ? `Audit #${id} locked on Base (${usdc(a.budget as bigint)} USDC, tx: ${short(tx)}) -> assigned to Primary Agent ${short(a.primaryAgent as string)}`
              : `${label} #${id} locked (0.01 USDC watchdog fee) on Base (tx: ${short(tx)}) -> assigned to Primary Agent ${short(a.primaryAgent as string)}`);
          }
          if (live) this.onWork(id!);
          break;
        case "AgentHeartbeat":
          r!.heartbeats++;
          r!.heartbeatTxs = [...(r!.heartbeatTxs ?? []), tx].slice(-40);
          if (live) this.push("ok", `${this.role(a.agent as string)} heartbeat #${r!.heartbeats} confirmed on-chain for ${(await this.taskLabel(id!)).toLowerCase()} #${id} (tx: ${short(tx)})`);
          break;
        case "TaskReassigned":
          r!.callbacks.failover = tx;
          if (live) this.push("reactive", `Callback landed on Base: ${(await this.taskLabel(id!)).toLowerCase()} #${id} reassigned -> Backup Agent ${short(a.backupAgent as string)} takes over (tx: ${short(tx)})`);
          if (live) this.onWork(id!);
          break;
        case "WorkSubmitted": {
          r!.submittedTx = tx;
          if (!live) break;
          const ok = await this.verifyReport(id!, a.auditReportURI as string);
          const label = await this.taskLabel(id!);
          this.push(ok === false ? "warn" : "ok", `${label === "Audit" ? "Audit report" : `${label} delivery`} for #${id} submitted by ${this.role(a.agent as string)}${ok === true ? " & verified (SHA-256 match)" : ok === false ? " — SHA-256 MISMATCH" : ""} (tx: ${short(tx)})`);
          break;
        }
        case "TaskCompleted":
          r!.settledTx = tx;
          if (a.autoReleased) r!.callbacks.autoRelease = tx;
          if (live) {
            const label = await this.taskLabel(id!);
            this.push("ok", a.autoReleased
              ? `${label} #${id} auto-released by Reactive callback: ${usdc(a.amount as bigint)} USDC paid to ${short(a.recipient as string)} (tx: ${short(tx)})`
              : `${label} #${id} settled: client approved, ${usdc(a.amount as bigint)} USDC paid to ${short(a.recipient as string)} (tx: ${short(tx)})`);
          }
          break;
        case "TaskRefunded":
          r!.settledTx = tx;
          r!.callbacks.refund = tx;
          if (live) this.push("warn", `${await this.taskLabel(id!)} #${id} execution expired: ${usdc(a.amount as bigint)} USDC refunded to client (tx: ${short(tx)})`);
          break;
        case "HeartbeatTick":
          if (live) this.push("info", `Wake-up tick emitted on ${NETWORK_PROFILE.name === "base" ? "Base" : "Base Sepolia"} (tx: ${short(tx)}) -> Reactive Network re-checks every timer`);
          break;
        case "EscalationRequested":
          r!.escalation = { ...r!.escalation, reason: a.reason as string, requestTx: tx };
          if (live) {
            const rec = r!;
            setTimeout(() => {
              if (!rec.dispatched.escalation) this.mcpTrace(id, "escalation callback delayed", () => traceOriginEvent(NETWORK_PROFILE.chainId, tx, RNK_NET));
            }, 120_000).unref?.();
          }
          break;
        case "AgentQuarantined":
          this.quarantined.add(String(a.agent).toLowerCase());
          if (live) this.push("alert", `Agent ${short(String(a.agent))} quarantined at ${Number(a.strikes)} strikes`);
          break;
        case "AgentRevived":
          this.quarantined.delete(String(a.agent).toLowerCase());
          this.strikes.set(String(a.agent).toLowerCase(), 0);
          break;
        case "CircuitBreakerTripped":
          this.breakerTripped = true;
          if (live) this.push("alert", `FloatPool circuit breaker tripped at ${Number(a.escalationsInWindow)} escalations`);
          break;
        case "CircuitBreakerReset":
          this.breakerTripped = false;
          if (live) this.push("ok", "FloatPool circuit breaker reset");
          break;
        case "AdvancePauseChanged":
          this.advancesPaused = Boolean(a.paused);
          break;
        case "EscalationApproved":
          r!.callbacks.escalation = tx;
          r!.escalation = { ...r!.escalation, advanceTx: tx, agent: a.agent as string, principal: (a.principal as bigint).toString() };
          if (live) this.push("reactive", `Callback landed on ${NETWORK_PROFILE.name === "base" ? "Base" : "Base Sepolia"}: escalation approved for #${id} -> FloatPool advanced ${usdc(a.principal as bigint)} USDC to ${this.role(a.agent as string)} (tx: ${short(tx)})`);
          break;
        case "EscalationDeclined":
          r!.callbacks.escalation = tx;
          r!.escalation = { ...r!.escalation, advanceTx: tx, declined: true };
          if (live) {
            const data = a.reason as Hex;
            let name: string | undefined;
            try { name = decodeErrorResult({ abi: poolErrors, data }).errorName; } catch { /* not a FloatPool error */ }
            this.push("warn", `Escalation callback for #${id} landed but FloatPool declined the advance${name ? ` (${name})` : ""} (tx: ${short(tx)})`);
            this.mcpTrace(id, `advance declined${name ? `: ${name}` : ""}`, async () => {
              const t = await explainError(data && data !== "0x" ? { data } : { name: name ?? "unknown" });
              return name && t.verdict === "UNKNOWN_ERROR"
                ? { ...t, verdict: name, summary: `SnowMoonFloatPool.${name}() (decoded from the pool ABI; not a Reactive platform error per explain_error) — the Reactive callback itself was delivered.` }
                : t;
            });
          }
          break;
        case "AdvanceSettled":
          r!.escalation = { ...r!.escalation, repaid: (a.advanceRepaid as bigint).toString(), agentNet: (a.agentNet as bigint).toString(), repayTx: tx };
          if (live) this.push("ok", `WATERFALL #${id}: FloatPool repaid ${usdc(a.advanceRepaid as bigint)} USDC first -> agent net ${usdc(a.agentNet as bigint)} USDC, same tx (${short(tx)})`);
          break;
        case "AdvanceIssued":
          r!.escalation = { ...r!.escalation, fee: (a.fee as bigint).toString() };
          this.advances.set(id!.toString(), { taskId: id!.toString(), agent: a.agent as string, principal: (a.principal as bigint).toString(),
            fee: (a.fee as bigint).toString(), rateBps: Number(a.rateBps), status: "open", issuedTx: tx, block: log.blockNumber.toString() });
          break;
        case "AdvanceRepaid":
        case "AdvanceWrittenOff": {
          const adv = this.advances.get(id!.toString());
          if (adv) { adv.status = log.eventName === "AdvanceRepaid" ? "repaid" : "written_off"; adv.closedTx = tx; }
          if (live && log.eventName === "AdvanceWrittenOff") this.push("warn", `FloatPool wrote off the advance on refunded audit #${id}: reserve absorbs the loss first (tx: ${short(tx)})`);
          break;
        }
        case "RateChanged":
          this.rateHistory.push({ agent: a.agent as string, bps: Number(a.newRateBps), tx, block: log.blockNumber.toString() });
          if (live) this.push("info", `FloatPool credit curve: ${this.role(a.agent as string)} advance rate -> ${(Number(a.newRateBps) / 100).toFixed(0)}% (tx: ${short(tx)})`);
          break;
        case "Deposited":
          this.deposits.push({ lp: a.lp as string, assets: (a.assets as bigint).toString(), tx });
          break;
        case "CallbackSkipped":
          if (live) this.push("info", `Stale Reactive callback for ${(await this.taskLabel(id!)).toLowerCase()} #${id} ignored safely (tx: ${short(tx)})`);
          break;
      }
    }
  }

  private async retryRpc<T>(method: string, range: string, request: () => Promise<T>, log: (message: string) => void): Promise<T> {
    let backoffMs = 1_000;
    for (;;) {
      try {
        return await request();
      } catch (error) {
        const message = rpcErrorMessage(error);
        this.error = `${method} range ${range}: ${message}`;
        if (method === "eth_getLogs" && range.startsWith("reactive ")) this.reactiveError = message;
        this.ready = false;
        log(`RPC ${method} range ${range} failed: ${message}; retrying in ${backoffMs}ms`);
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        backoffMs = Math.min(backoffMs * 2, 30_000);
      }
    }
  }

  private async handleReactiveLog(log: { eventName: string; args: any; transactionHash: Hex }, live: boolean) {
    if (log.eventName === "StrikeRecorded") {
      const agent = String(log.args.agent).toLowerCase();
      const strikes = Number(log.args.strikes);
      const role = agent === this.cfg.agents.backup.toLowerCase() ? "Backup" : "Primary";
      this.strikes.set(agent, strikes);
      if (live) this.push("reactive", `${log.args.taskId !== undefined ? `#${log.args.taskId} ` : ""}Strike #${strikes} recorded for ${role} Agent`);
      return;
    }
    if (log.eventName === "AgentQuarantined") {
      const agent = String(log.args.agent).toLowerCase();
      this.quarantined.add(agent);
      if (live) this.push("alert", `Reactive quarantined ${short(agent)} at ${Number(log.args.strikes)} strikes`);
      return;
    }
    if (log.eventName === "CircuitBreakerDispatched") {
      this.breakerTripped = true;
      if (live) this.push("alert", `Reactive circuit breaker tripped at ${Number(log.args.escalationsInWindow)} escalations`);
      if (live) this.mcpTrace(undefined, "circuit breaker", () => traceReactiveTx(log.transactionHash as Hex, RNK_NET));
      return;
    }
    if (log.eventName === "EscalationSuppressed") {
      if (live) this.push("warn", `Escalation #${log.args.taskId} suppressed by the FloatPool circuit breaker`);
      return;
    }
    const kind = KINDS[Number(log.args.kind)];
    if (!kind || log.args.taskId === undefined || log.args.originTxHash === undefined) return;
    const reactiveTx = log.transactionHash as Hex;
    this.rec(log.args.taskId as bigint).dispatched[kind] = { originTx: numberToHex(log.args.originTxHash as bigint, { size: 32 }), reactiveTx, originChainId: log.args.originChainId !== undefined ? Number(log.args.originChainId) : undefined };
    if (live) {
      const what = { failover: "Missed heartbeat detected", autoRelease: "Review window expired", refund: "Execution deadline passed", escalation: "EscalationRequested observed" }[kind];
      const then = { failover: "failover", autoRelease: "auto-release", refund: "refund", escalation: "escalation approval (FloatPool advance)" }[kind];
      this.push("alert", `REACTIVE: ${what} on audit #${log.args.taskId} -> triggering ${then} callback... (tx: ${short(reactiveTx)})`);
      this.mcpTrace(log.args.taskId, `${kind} reaction`, () => traceReactiveTx(reactiveTx, RNK_NET));
    }
  }

  /** Historical scan from the deploy block up to the live-streaming start point. Runs in the
   *  background; ranges never overlap the live cursor, so nothing is double-counted. */
  private async backfill(start: bigint, upto: bigint, log: (m: string) => void) {
    try {
      let cursor = start - 1n;
      while (cursor < upto) {
        const from = cursor + 1n;
        const to = upto - cursor > this.cfg.blockRange ? cursor + this.cfg.blockRange : upto;
        await this.retryRpc("eth_getLogs", `base ${from}-${to}`, () => this.scanEscrow(from, to, false), log);
        cursor = to;
      }
      if (this.cfg.reactive) {
        const rStart = this.restoredReactiveCursor && this.restoredReactiveCursor > (this.cfg.reactiveDeployBlock || 0n) ? this.restoredReactiveCursor : (this.cfg.reactiveDeployBlock || 0n);
        const rEnd = this.reactiveCursor;
        let rc = rStart > 0n ? rStart - 1n : rEnd > 9000n ? rEnd - 9000n : 0n;
        while (rc < rEnd) {
          const from = rc + 1n;
          const to = rEnd - rc > 9000n ? rc + 9000n : rEnd;
          const logs = await this.retryRpc("eth_getLogs", `reactive ${from}-${to}`, () => this.lasna.getContractEvents({
            address: this.cfg.reactive!, abi: reactiveEvents, fromBlock: from, toBlock: to,
          }), log);
          for (const l of logs) await this.handleReactiveLog(l, false);
          rc = to;
        }
      }
      this.push("info", `Indexer history backfill complete: ${this.tasks.size} audit(s) indexed from Base block ${start}${this.cfg.reactive ? " + Reactive" : ""}.`);
      log(`backfill complete: ${this.tasks.size} audits from block ${start} to ${upto}`);
    } catch (e) {
      log(`backfill failed (live streaming unaffected): ${rpcErrorMessage(e)}`);
    }
  }

  private async scanReactive(live: boolean, log: (message: string) => void) {
    if (!this.cfg.reactive) return;
    const head = await this.retryRpc("eth_blockNumber", "reactive latest", () => this.lasna.getBlockNumber(), log);
    if (this.reactiveCursor === 0n) this.reactiveCursor = this.cfg.reactiveDeployBlock || (head > 9000n ? head - 9000n : 0n);
    while (this.reactiveCursor < head) {
      const from = this.reactiveCursor + 1n;
      const to = head - this.reactiveCursor > 9000n ? this.reactiveCursor + 9000n : head;
      const logs = await this.retryRpc("eth_getLogs", `reactive ${from}-${to}`, () => this.lasna.getContractEvents({
        address: this.cfg.reactive!, abi: reactiveEvents, fromBlock: from, toBlock: to,
      }), log);
      for (const l of logs) await this.handleReactiveLog(l, live);
      this.reactiveCursor = to;
    }
    this.reactiveError = null;
  }

  /** Starts live streaming from the chain head immediately, then backfills history in the
   *  background — a freshly locked task is seen within one poll instead of waiting for a
   *  full rescan from the deploy block (which took 15+ minutes on public RPCs). */
  async run(pollMs: number, log: (m: string) => void) {
    const head = await this.retryRpc("eth_blockNumber", "base latest", () => this.base.getBlockNumber(), log);
    const persisted = await this.restorePersisted(log);
    if (persisted.reactiveCursor) this.restoredReactiveCursor = persisted.reactiveCursor;
    const floor = this.cfg.deployBlock || (head > 5000n ? head - 5000n : 0n);
    const start = persisted.baseCursor && persisted.baseCursor > floor ? persisted.baseCursor : floor;
    setInterval(() => { void this.persistNow(); }, 15_000).unref();
    if (this.cfg.reactive) {
      const rHead = await this.retryRpc("eth_blockNumber", "reactive latest", () => this.lasna.getBlockNumber(), log);
      this.reactiveCursor = rHead;
    }
    this.cursor = head;
    this.error = null;
    this.ready = true;
    this.push("info", `Indexer streaming live from Base block ${head} — new tasks are seen within seconds; history backfill runs in the background.`);
    this.onSynced();
    void this.backfill(start, head, log);
    for (;;) {
      await new Promise((r) => setTimeout(r, pollMs));
      try {
        const now = await this.retryRpc("eth_blockNumber", "base latest", () => this.base.getBlockNumber(), log);
        while (this.cursor < now) {
          const from = this.cursor + 1n;
          const to = now - this.cursor > this.cfg.blockRange ? this.cursor + this.cfg.blockRange : now;
          await this.retryRpc("eth_getLogs", `base ${from}-${to}`, () => this.scanEscrow(from, to, true), log);
          this.cursor = to;
        }
        await this.scanReactive(true, log);
        this.error = null;
        this.ready = true;
      } catch (error) {
        this.error = rpcErrorMessage(error);
        log(`indexer poll failed: ${this.error}`);
      }
    }
  }
}
