import { mkdir, readFile, writeFile } from "node:fs/promises";
import { kvGet, kvSet } from "./db.js";
import path from "node:path";
import { formatUnits, type Hex } from "viem";
import type { ChainClient, Role } from "./chainClient.js";
import { readChallenge, signPayment, encodeB64 } from "./x402.js";
import { NETWORK_PROFILE } from "./network.js";

/**
 * Treasury: the single path that moves money for a worker, modelled on Snapfall's durable advance lifecycle.
 *   requested -> pending_chain (EscalationRequested mined, waiting for the Reactive callback)
 *             -> executed (FloatPool advance landed) | declined | timed_out
 *   executed  -> specialist_paid (x402 EIP-3009 settlement confirmed on-chain)
 * Every transition is persisted before the next side effect. After a restart a record is resumed from chain
 * state (escrow.escalated / pool.openAdvanceOf); an escalation is never re-sent once the chain shows it.
 */
export type TreasuryState = "requested" | "pending_chain" | "executed" | "declined" | "timed_out" | "specialist_paid" | "failed";

export interface TreasuryRecord {
  taskId: string;
  role: Role;
  reason: string;
  state: TreasuryState;
  escalationTx: Hex | null;
  principal: string | null;
  fee: string | null;
  specialistPrice: string | null;
  specialistTx: Hex | null;
  specialist: string | null;
  specialistModel?: string;
  specialistProvider?: "near-ai" | "gemini" | "external";
  specialistFallbacks?: { model: string; reason: string }[];
  error: string | null;
  updatedAt: number;
}

export interface SpecialistResult {
  markdown: string;
  model: string;
  provider: "near-ai" | "gemini" | "external";
  fallbacks: { model: string; reason: string }[];
  settleTx: Hex;
  payTo: string;
  amount: string;
}

export function mergeSpecialistReport(
  primaryReport: string,
  specialist: SpecialistResult,
  context: { reason: string; escalationTx?: Hex | null; principal?: string | null; fee?: string | null },
): string {
  const amount = (value?: string | null) => value == null ? "?" : usdc(value);
  const fallbacks = specialist.fallbacks.length
    ? specialist.fallbacks.map((item) => `\`${item.model}\` (${item.reason})`).join("; ")
    : "none";
  return [
    primaryReport.trim(), "", "---", "", "## Escalation: x402 Specialist Review", "",
    "| | |", "|---|---|",
    `| **Trigger** | ${context.reason} |`,
    `| **Reactive escalation tx** | \`${context.escalationTx ?? "n/a"}\` |`,
    `| **FloatPool advance** | ${amount(context.principal)} USDC (fee ${amount(context.fee)} USDC, repaid first at settlement) |`,
    `| **Specialist** | \`${specialist.payTo}\` |`,
    `| **x402 payment** | ${amount(specialist.amount)} USDC via EIP-3009 · tx \`${specialist.settleTx}\` |`,
    `| **Provider** | ${specialist.provider} |`,
    `| **Model** | \`${specialist.model}\` |`,
    `| **Fallbacks** | ${fallbacks} |`, "",
    specialist.markdown.trim(), "",
  ].join("\n");
}

type Push = (level: "info" | "ok" | "warn", text: string) => void;
const usdc = (v: bigint | string) => formatUnits(BigInt(v), 6);
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("aborted"));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); reject(new Error("aborted")); }, { once: true });
  });

export class Treasury {
  private records = new Map<string, TreasuryRecord>();
  private hiring = new Set<string>();
  private readonly file: string;
  private inflight = new Map<string, Promise<TreasuryRecord>>();

  constructor(private chain: ChainClient, dataDir: string, private specialistUrl: string, private push: Push,
    private callbackTimeoutMs = 300_000) {
    this.file = path.join(dataDir, "treasury.json");
  }

  async load(): Promise<void> {
    try {
      const rows = JSON.parse(await readFile(this.file, "utf8")) as TreasuryRecord[];
      for (const r of rows) this.records.set(r.taskId, r);
    } catch {
      try {
        const rows = JSON.parse((await kvGet("treasury")) ?? "[]") as TreasuryRecord[];
        for (const r of rows) this.records.set(r.taskId, r);
        if (rows.length) await this.persist();
      } catch { /* first boot */ }
    }
  }

  all(): TreasuryRecord[] { return [...this.records.values()].sort((a, b) => Number(b.taskId) - Number(a.taskId)); }
  get(taskId: bigint) { return this.records.get(taskId.toString()) ?? null; }

  private async persist() {
    await mkdir(path.dirname(this.file), { recursive: true });
    await writeFile(this.file, JSON.stringify(this.all(), null, 2), "utf8");
  }

  private async save(r: TreasuryRecord, patch: Partial<TreasuryRecord>) {
    Object.assign(r, patch, { updatedAt: Date.now() });
    this.records.set(r.taskId, r);
    await this.persist();
    await kvSet("treasury", JSON.stringify(this.all()));
  }

  /** Request escalation and wait for the Reactive-approved advance. Exactly-once per task. */
  escalate(role: Role, taskId: bigint, reason: string, signal?: AbortSignal): Promise<TreasuryRecord> {
    const key = taskId.toString();
    const running = this.inflight.get(key);
    if (running) return running;
    const p = this.runEscalation(role, taskId, reason, signal).finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  private async runEscalation(role: Role, taskId: bigint, reason: string, signal?: AbortSignal): Promise<TreasuryRecord> {
    const key = taskId.toString();
    let r = this.records.get(key);
    if (r && ["executed", "specialist_paid", "declined"].includes(r.state)) return r;
    if (!r) {
      r = { taskId: key, role, reason, state: "requested", escalationTx: null, principal: null, fee: null,
        specialistPrice: null, specialistTx: null, specialist: null, error: null, updatedAt: Date.now() };
      await this.save(r, {});
    }
    if (!(await this.chain.isEscalated(taskId))) {
      this.push("warn", `ESCALATION: #${taskId} ${reason} -> emitting EscalationRequested on ${NETWORK_PROFILE.name === "base" ? "Base" : "Base Sepolia"}...`);
      const tx = await this.chain.requestEscalation(role, taskId, reason.slice(0, 120));
      await this.save(r, { escalationTx: tx, state: "pending_chain" });
      this.push("info", `#${taskId} EscalationRequested mined (tx: ${tx}) -> waiting for REACTIVE ${NETWORK_PROFILE.name === "base" ? "MAINNET" : "LASNA"} escalation callback...`);
    } else if (r.state === "requested") {
      await this.save(r, { state: "pending_chain" });
    }

    const deadline = Date.now() + this.callbackTimeoutMs;
    while (Date.now() < deadline) {
      const adv = await this.chain.openAdvanceOf(taskId).catch(() => null);
      if (adv?.open) {
        await this.save(r, { state: "executed", principal: adv.principal.toString(), fee: adv.fee.toString() });
        this.push("ok", `FLOATPOOL: advance ${usdc(adv.principal)} USDC issued to ${role} agent for #${taskId} (fee ${usdc(adv.fee)} USDC, repaid first at settlement)`);
        return r;
      }
      const status = await this.chain.advanceStatus(taskId).catch(() => 0);
      if (status >= 2) break;
      const declined = await this.declined(taskId);
      if (declined) {
        await this.save(r, { state: "declined", error: "pool declined the advance" });
        this.push("warn", `#${taskId} FloatPool declined the advance -> continuing with the base deliverable`);
        return r;
      }
      await sleep(4000, signal);
    }
    await this.save(r, { state: "timed_out", error: "no Reactive callback before timeout" });
    this.push("warn", `#${taskId} no escalation callback within ${this.callbackTimeoutMs / 1000}s -> continuing without specialist`);
    return r;
  }

  private async declined(taskId: bigint): Promise<boolean> {
    const pub = this.chain.publicClient;
    const head = await pub.getBlockNumber();
    const logs = await pub.getContractEvents({
      address: this.chain.escrow, abi: (await import("./chainClient.js")).escrowAbi, eventName: "EscalationDeclined",
      args: { taskId }, fromBlock: head > 150n ? head - 150n : 0n, toBlock: head,
    } as never).catch(() => []);
    return (logs as unknown[]).length > 0;
  }

  /** x402 buyer: hire the specialist, paying from the advance with an EIP-3009 authorization. One hire in flight per task. */
  async hireSpecialist(
    role: Role,
    taskId: bigint,
    body: Record<string, unknown>,
    signal?: AbortSignal,
    endpoint?: string,
  ): Promise<SpecialistResult | null> {
    const k = taskId.toString();
    if (this.hiring.has(k)) return null;
    this.hiring.add(k);
    try { return await this.hireSpecialistOnce(role, taskId, body, signal, endpoint); } finally { this.hiring.delete(k); }
  }

  private async hireSpecialistOnce(
    role: Role,
    taskId: bigint,
    body: Record<string, unknown>,
    signal?: AbortSignal,
    endpoint?: string,
  ): Promise<SpecialistResult | null> {
    const r = this.records.get(taskId.toString());
    if (!r || r.state !== "executed" || !r.principal) return null;
    const url = endpoint || `${this.specialistUrl}/specialist/audit`;
    const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, taskId: taskId.toString() }), signal };
    const first = await fetch(url, init);
    if (first.status !== 402) throw new Error(`specialist did not challenge (HTTP ${first.status})`);
    const challenge = await readChallenge(first);
    const usdcAddress = (process.env.USDC_ADDRESS || NETWORK_PROFILE.defaultUsdc).toLowerCase();
    const accept = challenge?.accepts.find((a) =>
      a.scheme === "exact" && a.network === NETWORK_PROFILE.caip2 && a.asset.toLowerCase() === usdcAddress);
    if (!accept) throw new Error(`specialist sent no payable exact/${NETWORK_PROFILE.caip2} option for configured USDC`);
    const maxPrice = BigInt(Math.round(Number(process.env.SPECIALIST_MAX_PRICE_USDC || (NETWORK_PROFILE.name === "base" ? "0.03" : "0.6")) * 1_000_000));
    const allowedAmount = maxPrice < BigInt(r.principal) ? maxPrice : BigInt(r.principal);
    if (BigInt(accept.amount) > allowedAmount) throw new Error(`specialist price ${usdc(accept.amount)} exceeds policy cap ${usdc(allowedAmount)}`);
    this.push("info", `#${taskId} x402: specialist ${accept.payTo.slice(0, 6)}…${accept.payTo.slice(-4)} replied 402 Payment Required (${usdc(accept.amount)} USDC) -> signing EIP-3009 authorization`);
    const payment = await signPayment(this.chain.account(role) as never, accept, challenge!.x402Version);
    const paymentHeader = challenge!.x402Version === 2 ? "payment-signature" : "x-payment";
    const paid = await fetch(url, { ...init, headers: { ...init.headers, [paymentHeader]: encodeB64(payment) } });
    if (!paid.ok) throw new Error(`specialist rejected payment (HTTP ${paid.status}: ${(await paid.text()).slice(0, 160)})`);
    const raw = await paid.json() as Partial<SpecialistResult>;
    if (typeof raw.markdown !== "string" || typeof raw.model !== "string" || typeof raw.settleTx !== "string") {
      throw new Error("specialist response is missing model or report metadata");
    }
    const out: SpecialistResult = {
      markdown: raw.markdown,
      model: raw.model,
      provider: raw.provider === "near-ai" || raw.provider === "gemini" || raw.provider === "external" ? raw.provider : "external",
      fallbacks: Array.isArray(raw.fallbacks) ? raw.fallbacks.filter((item) => item && typeof item.model === "string" && typeof item.reason === "string") : [],
      settleTx: raw.settleTx,
      payTo: typeof raw.payTo === "string" ? raw.payTo : accept.payTo,
      amount: typeof raw.amount === "string" ? raw.amount : accept.amount,
    };
    await this.save(r, {
      state: "specialist_paid",
      specialistTx: out.settleTx,
      specialistPrice: accept.amount,
      specialist: accept.payTo,
      specialistModel: out.model,
      specialistProvider: out.provider,
      specialistFallbacks: out.fallbacks,
    });
    this.push("ok", `#${taskId} x402: payment settled on ${NETWORK_PROFILE.name === "base" ? "Base" : "Base Sepolia"} (tx: ${out.settleTx}) -> specialist delivered ${out.model} review`);
    return out;
  }
}
