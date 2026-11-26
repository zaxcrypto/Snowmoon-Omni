"use client";

import { useConnectModal } from "@rainbow-me/rainbowkit";
import { useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { isAddress, parseEventLogs, parseUnits, zeroAddress, type Address } from "viem";
import { useAccount, usePublicClient } from "wagmi";
import { useSignMessage } from "@/lib/walletChain";
import { useSessionToken } from "@/lib/session";
import { escrowAbi, usdcAbi } from "@/lib/abi";
import {
  CAPABILITIES,
  MAX_SPEC_CHARS,
  capabilityById,
  encodeSpec,
  transferPromptMode,
  type AttachedFile,
  type CapabilityId,
} from "@/lib/capabilities";
import { ATTACHMENT_ACCEPT, readAttachedFile } from "@/lib/attachments";
import {
  SAMPLE_CONTRACT,
  TIMER_PRESETS,
  USDC_DECIMALS,
  type TimerPreset,
} from "@/lib/config";
import { errorMessage, formatUsdc } from "@/lib/format";
import { postCircleExec, reactiveOffline, useAgentStatus, useCircleUserWallet, useReactiveMcp, useTasks, useTx, useUsdc } from "@/lib/hooks";
import { useNetwork } from "@/lib/network-provider";
import { Icon } from "./Icons";
import { ChatTask } from "./ChatTask";
import { loadChat, saveChat } from "@/lib/chats";

type Mode = "chat";

type TransferMode = "DIRECT_TRANSFER" | "CROSS_CHAIN_BRIDGE";
type CctpFields = { mode?: TransferMode; src?: string; dst?: string; amount?: string; recipient?: string };
interface PreflightCheck { id: string; label: string; status: "pass" | "fail" | "warn" | "skip"; detail: string }
interface CrossChainPreflight {
  ok: boolean; missing: string[]; ambiguous: string[]; fields: CctpFields; checks: PreflightCheck[];
  spec: { mode: TransferMode; src: string; dst: string; amount: string; recipient: string } | null; specText: string | null;
  quote: { feeBps: number; maxFee: string; burnAmount: string } | null; wallet: string | null;
  needsWalletSetup: boolean; faucetUrl: string; checkedAt: string; isSelfBridge?: boolean; amountNote?: string;
}

interface ChatResponse {
  intent: "CHAT" | "ACTIONABLE_TASK" | "INCOMPLETE" | "CROSS_CHAIN" | TransferMode;
  transfer?: CrossChainPreflight;
  crossChain?: CrossChainPreflight;
  reply: string;
  task?: { scope: string; capability: CapabilityId; recommendedBudget: string; plan: string[] };
  missing?: string[];
  fields?: { target?: string; chain?: string; budget?: string };
  invalidReason?: string;
  router: { provider: "near-ai" | "gemini" | "heuristic"; model: string };
}

interface Draft { text: string; files: AttachedFile[]; capability: CapabilityId; budget: string; picked?: boolean; spec?: string }

interface BudgetValue { value: string; valid: boolean }

function isValidBudgetValue(value: string): boolean {
  const amount = Number(value);
  return Number.isFinite(amount) && amount > 0 && /^\d+(\.\d{1,6})?$/.test(value);
}

function normalizeBudgetValue(raw: string): BudgetValue {
  const rawValue = raw.trim().replace(/\s*USDC$/i, "");
  const commasValid = !rawValue.includes(",") || /^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(rawValue);
  const value = rawValue.replace(/,/g, "");
  if (!commasValid || !isValidBudgetValue(value)) return { value, valid: false };
  const [whole, fraction] = value.split(".");
  const normalizedWhole = whole!.replace(/^0+(?=\d)/, "");
  const normalizedFraction = fraction?.replace(/0+$/, "");
  return { value: normalizedFraction ? `${normalizedWhole}.${normalizedFraction}` : normalizedWhole, valid: true };
}

function explicitPromptBudget(text: string): BudgetValue | undefined {
  const prompt = text.replace(/\n*\[intake answers\][^\n]*/g, "");
  const match = /(?<![\d,.])([+-]?(?:[\d,]+(?:\.\d*)?|\.\d+))\s*USDC\b/i.exec(prompt);
  return match ? normalizeBudgetValue(match[1]!) : undefined;
}

function budgetFieldValue(raw: string): BudgetValue {
  const match = /(?<![\d,.])([+-]?(?:[\d,]+(?:\.\d*)?|\.\d+))/.exec(raw);
  return match ? normalizeBudgetValue(match[1]!) : { value: raw.trim(), valid: false };
}

type Msg =
  | { id: number; role: "user"; draft: Draft; mode: Mode }
  | { id: number; role: "assistant"; data: ChatResponse; draft: Draft }
  | { id: number; role: "task"; taskId: bigint; hash: string; draft: Draft }
  | { id: number; role: "error"; text: string };

type NewMsg = Msg extends infer M ? (M extends Msg ? Omit<M, "id"> : never) : never;

const ACCEPT = ATTACHMENT_ACCEPT;
const MAX_FILE_BYTES = 200_000;
const MAX_FILES = 4;
const BUDGET_VALIDATION_NOTE = "Choose a USDC budget.";
let nextId = 1;

function usePopover() {
  const [open, setOpen] = useState<null | "cap" | "budget" | "settings">(null);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(null); };
    const onKey = (e: globalThis.KeyboardEvent) => e.key === "Escape" && setOpen(null);
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDoc); document.removeEventListener("keydown", onKey); };
  }, [open]);
  return { open, setOpen, ref };
}

function lockedTaskFor(thread: Msg[], id: number): Extract<Msg, { role: "task" }> | undefined {
  for (const x of thread.slice(thread.findIndex((y) => y.id === id) + 1)) {
    if (x.role === "assistant") return undefined;
    if (x.role === "task") return x;
  }
  return undefined;
}

const CHAIN_CHOICES = ["Base", "Ethereum", "Reactive", "Other"];

function IntakeCard({ m, network, onContinue, busy }: {
  m: Extract<Msg, { role: "assistant" }>;
  network: string;
  onContinue: (params: { target?: string; chain?: string; budget?: string }) => void;
  busy: boolean;
}) {
  const missing = m.data.missing ?? [];
  const fields = m.data.fields ?? {};
  const presets = network === "mainnet" ? ["0.10", "0.50", "1.00"] : ["1", "2", "5"];
  const [target, setTarget] = useState(fields.target ?? "");
  const [chain, setChain] = useState(fields.chain ?? "");
  const [budget, setBudget] = useState(fields.budget ?? "");
  const ready = missing.every((f) => (f === "target" ? target.trim() : f === "chain" ? chain.trim() : budget.trim()));
  return (
    <div className="mt-3 border-t border-line pt-3">
      <div className="text-[13px] font-semibold text-ink">A few details needed</div>
      {m.data.invalidReason && <p className="mt-1 text-[12px] text-neg">{m.data.invalidReason}</p>}
      {missing.includes("target") && (
        <div className="mt-2.5">
          <div className="text-[11px] text-muted-2">Target · GitHub repo URL, contract address, or paste Solidity</div>
          <input className="field mt-1 !w-full !text-xs" placeholder="https://github.com/owner/repo · 0x… · or paste code" value={target.startsWith("attached/pasted") ? "" : target} onChange={(e) => setTarget(e.target.value)} />
        </div>
      )}
      {missing.includes("chain") && (
        <div className="mt-2.5">
          <div className="text-[11px] text-muted-2">Target chain</div>
          <div className="mt-1 flex flex-wrap gap-1.5">
            {CHAIN_CHOICES.map((c) => (
              <button key={c} type="button" className={`pill ${chain === c ? "pill-on" : ""}`} onClick={() => setChain(c)}>{c}</button>
            ))}
          </div>
        </div>
      )}
      {missing.includes("budget") && (
        <div className="mt-2.5">
          <div className="text-[11px] text-muted-2">Budget</div>
          <div className="mt-1 flex flex-wrap gap-1.5">
            {presets.map((b) => (
              <button key={b} type="button" className={`pill ${budget === b ? "pill-on" : ""}`} onClick={() => setBudget(b)}>{b} USDC</button>
            ))}
          </div>
        </div>
      )}
      <button className="btn btn-sm btn-snow mt-3" disabled={busy || !ready} onClick={() => onContinue({ target: target.trim() || undefined, chain: chain.trim() || undefined, budget: budget.trim() || undefined })}>
        Continue
      </button>
    </div>
  );
}

const CCTP_CHAINS = [
  { id: "base-sepolia", label: "Base Sepolia" },
  { id: "unichain-sepolia", label: "Unichain Sepolia" },
];
const chainLabel = (id?: string) => CCTP_CHAINS.find((c) => c.id === id)?.label ?? id ?? "?";
const MARK: Record<PreflightCheck["status"], string> = { pass: "✓", fail: "✕", warn: "!", skip: "–" };

/** Pre-Flight Rules Board: every rule is checked by the agent against official RPCs and Circle before anything is locked or moved. */
function TransferCard({ m, busy, lockedTask, onRecheck, onLock }: {
  m: Extract<Msg, { role: "assistant" }>;
  busy: boolean;
  lockedTask?: bigint;
  onRecheck: (fields: CctpFields) => void;
  onLock: (fee: string, fields: CctpFields) => void;
}) {
  const pf = m.data.transfer ?? m.data.crossChain!;
  const mode = pf.spec?.mode ?? pf.fields.mode ?? (pf.fields.src && pf.fields.src === pf.fields.dst ? "DIRECT_TRANSFER" : "CROSS_CHAIN_BRIDGE");
  const rc = useReactiveMcp().data?.current;
  const { address, isConnected } = useAccount();
  const { openConnectModal } = useConnectModal();
  const { data: circle } = useCircleUserWallet();
  const rcDown = reactiveOffline(rc);
  const [src, setSrc] = useState(pf.fields.src ?? "");
  const [dst, setDst] = useState(pf.fields.dst ?? "");
  const [amount, setAmount] = useState(pf.fields.amount ?? "");
  const [recipient, setRecipient] = useState(pf.fields.recipient ?? "");
  const fieldIssue = pf.missing.length > 0 || pf.ambiguous.length > 0 || pf.checks.some((c) => c.status === "fail" && ["fields", "recipient"].includes(c.id));
  const fields: CctpFields = {
    mode, src: src || undefined, dst: mode === "DIRECT_TRANSFER" ? src || undefined : dst || undefined,
    amount: amount.trim() || undefined, recipient: recipient.trim() || undefined,
  };
  const status = pf.ok ? "Ready" : fieldIssue ? "Action required" : "Blocked";
  const involved = mode === "DIRECT_TRANSFER" ? [pf.spec?.src ?? src] : [pf.spec?.src ?? src, pf.spec?.dst ?? dst];
  const faucetUrl = pf.faucetUrl || "https://faucet.circle.com";
  const gasFailure = pf.checks.find((c) => c.id === "gas" && c.status === "fail");
  const contractWarning = pf.checks.some((c) => c.id === "recipient" && c.status === "warn");
  return (
    <div className="mt-3 border-t border-line pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[13px] font-semibold text-ink">Pre-Flight Rules Board</span>
        <span className={`text-[11.5px] font-medium ${pf.ok ? "text-pos" : "text-neg"}`}>{status}</span>
        <span className="text-[11px] text-muted-2">checked {new Date(pf.checkedAt).toLocaleTimeString()}</span>
      </div>
      <ul className="pf-list mt-2">
        {pf.checks.map((c) => (
          <li key={c.id} className={`pf-row is-${c.status}`}>
            <span className="pf-mark" aria-hidden="true">{MARK[c.status]}</span>
            <span className="min-w-0"><span className="text-ink-2">{c.label}</span><span className="pf-detail">{c.detail}</span></span>
          </li>
        ))}
      </ul>
      {lockedTask === undefined && fieldIssue && (
        <div className="mt-3">
          <div className="text-[11px] text-muted-2">{mode === "DIRECT_TRANSFER" ? "Network" : "From"}</div>
          <div className="mt-1 flex flex-wrap gap-1.5">{CCTP_CHAINS.map((c) => <button key={c.id} type="button" className={`pill ${src === c.id ? "pill-on" : ""}`} onClick={() => { setSrc(c.id); if (mode === "DIRECT_TRANSFER") setDst(c.id); }}>{c.label}</button>)}</div>
          {mode === "CROSS_CHAIN_BRIDGE" && <>
            <div className="mt-2 text-[11px] text-muted-2">To</div>
            <div className="mt-1 flex flex-wrap gap-1.5">{CCTP_CHAINS.map((c) => <button key={c.id} type="button" className={`pill ${dst === c.id ? "pill-on" : ""}`} onClick={() => setDst(c.id)}>{c.label}</button>)}</div>
          </>}
          <div className="mt-2 grid gap-2 sm:grid-cols-[120px_1fr]">
            <label className="text-[11px] text-muted-2">Amount (USDC)<input className="field mt-1 !w-full !text-xs" inputMode="decimal" placeholder="10" value={amount} onChange={(e) => setAmount(e.target.value)} /></label>
            <label className="text-[11px] text-muted-2">Recipient (full 0x address{mode === "CROSS_CHAIN_BRIDGE" ? " · blank = your Circle wallet" : ""})<input className="field mono mt-1 !w-full !text-xs" placeholder={mode === "CROSS_CHAIN_BRIDGE" ? "0x… or leave blank for self-bridge" : "0x…"} value={recipient} onChange={(e) => setRecipient(e.target.value)} /></label>
          </div>
          <button className="btn btn-sm mt-3" disabled={busy || !src || (mode === "CROSS_CHAIN_BRIDGE" && !dst) || !amount.trim() || (mode === "DIRECT_TRANSFER" && !recipient.trim())} onClick={() => onRecheck(fields)}>Re-run pre-flight</button>
        </div>
      )}
      {gasFailure && pf.wallet && <button className="btn btn-sm mt-2" onClick={() => void navigator.clipboard?.writeText(pf.wallet!)}>Copy Circle deposit address</button>}
      {lockedTask !== undefined ? (
        <div className="mt-3 text-[12px] font-medium text-pos">Locked as Task #{lockedTask.toString()} · live progress below</div>
      ) : pf.ok && pf.spec ? (
        <div className="mt-3">
          <section className="rounded-xl border border-pos/30 bg-pos/5 p-3">
            <div className="text-[13px] font-semibold text-pos">Pre-Flight Verified</div>
            <div className="mt-2 text-[12px] text-muted">Circle EOA · <span className="mono break-all text-ink">{pf.wallet}</span></div>
            <div className="mt-1 text-[12px] text-muted">{involved.map((id) => `${chainLabel(id)} · ${circle?.balances[id as "base-sepolia" | "unichain-sepolia"]?.usdc ?? "—"} USDC · ${circle?.balances[id as "base-sepolia" | "unichain-sepolia"]?.eth ?? "—"} ETH`).join(" · ")}</div>
            <div className="mt-1 text-[12px] text-muted">Route · {mode === "DIRECT_TRANSFER" ? `${chainLabel(pf.spec.src)} · direct transfer` : `${chainLabel(pf.spec.src)} → ${chainLabel(pf.spec.dst)} · CCTP V2`}</div>
            <div className="mt-1 text-[12px] text-muted">Amount · {pf.spec.amount} USDC</div>
            <div className="mt-1 text-[12px] text-muted">Recipient · <span className="mono break-all text-ink">{pf.spec.recipient}</span> · {pf.isSelfBridge ? "Your Circle Agent Wallet · Self-Bridge" : contractWarning ? <span className="text-amber-600">Contract recipient warning</span> : "EOA verified"}</div>
            {pf.amountNote && <div className="mt-1.5 rounded-md border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 text-[11.5px] leading-snug text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300">{pf.amountNote}</div>}
            <div className="mt-1 text-[12px] text-muted">Watchdog fee 0.01 USDC · auto-settled after delivery</div>
          </section>
          {rcDown && <div className="jr-warn mt-3"><b>Execution is paused: the Reactive watchdog is offline.</b> Nothing was sent.</div>}
          <button className="btn btn-sm btn-snow mt-3" disabled={busy || rcDown || !isConnected || !address} onClick={() => onLock("0.01", pf.fields)}>Confirm &amp; Execute</button>
          <p className="mt-1.5 text-[11px] text-muted-2">No wallet popup: your Circle Agent Wallet approves and locks the 0.01 USDC watchdog fee, then executes the transfer. Reactive fails over if the primary stops.</p>
        </div>
      ) : (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {pf.needsWalletSetup && <button className="btn btn-sm" onClick={() => {
            if (!isConnected) openConnectModal?.();
            else window.dispatchEvent(new Event("snowmoon:circle-setup"));
          }}>Set up Circle Agent Wallet</button>}
          {!isConnected && pf.checks.some((c) => c.id === "wallet" && c.status === "fail") && <button className="btn btn-sm" onClick={() => openConnectModal?.()}>Connect external wallet</button>}
          {pf.checks.some((c) => c.id === "src-usdc" && c.status === "fail") && <a className="btn btn-sm" href={faucetUrl} target="_blank" rel="noreferrer">Claim USDC Faucet</a>}
          {lockedTask === undefined && !fieldIssue && !pf.needsWalletSetup && (
            <button className="btn btn-sm" disabled={busy || !src || (mode === "CROSS_CHAIN_BRIDGE" && !dst) || !amount || (mode === "DIRECT_TRANSFER" && !recipient)} onClick={() => onRecheck(fields)}>Re-run pre-flight</button>
          )}
        </div>
      )}
    </div>
  );
}

function AssistantBubble({ m, onLock, onIntake, onCctpRecheck, onCctpLock, network, busy, lockedTask }: {
  onCctpRecheck: (draft: Draft, fields: CctpFields) => void;
  onCctpLock: (draft: Draft, fee: string, fields: CctpFields) => void;
  m: Extract<Msg, { role: "assistant" }>;
  lockedTask?: Extract<Msg, { role: "task" }>;
  onLock: (draft: Draft) => void;
  onIntake: (draft: Draft, params: { target?: string; chain?: string; budget?: string }) => void;
  network: string;
  busy: boolean;
}) {
  const task = m.data.task;
  const taskBudget = lockedTask?.draft.budget || m.draft.budget || task?.recommendedBudget || "";
  const selectedBudget = taskBudget;
  const rc = useReactiveMcp().data?.current;
  const rcDown = reactiveOffline(rc);
  return (
    <div className="ai-card">
      <div className="report !text-[13.5px]"><ReactMarkdown remarkPlugins={[remarkGfm]}>{m.data.reply}</ReactMarkdown></div>
      {["DIRECT_TRANSFER", "CROSS_CHAIN_BRIDGE", "CROSS_CHAIN"].includes(m.data.intent) && (m.data.transfer || m.data.crossChain) && (
        <TransferCard m={m} busy={busy} lockedTask={lockedTask ? lockedTask.taskId : undefined} onRecheck={(f) => onCctpRecheck(m.draft, f)} onLock={(fee, f) => onCctpLock(m.draft, fee, f)} />
      )}
      {m.data.intent === "INCOMPLETE" && (
        <IntakeCard m={m} network={network} busy={busy} onContinue={(params) => onIntake(m.draft, params)} />
      )}
      {m.data.intent === "ACTIONABLE_TASK" && task && (
        <div className="mt-3 border-t border-line pt-3">
          <div className="text-[13px] font-semibold text-ink">Lock Escrow &amp; Dispatch</div>
          <div className="mt-2 text-[11px] text-muted-2">Scope</div>
          <div className="mt-0.5 whitespace-pre-wrap break-words text-[13px] text-ink-2">{task.scope}</div>
          <div className="mt-2 text-[12px] text-muted">Capability: {capabilityById(task.capability).label}</div>
          <div className="mt-1 text-[12px] text-muted">Budget: {taskBudget} USDC · change in the existing budget selector</div>
          {task.plan.length > 0 && (
            <ol className="mt-2 list-decimal space-y-1 pl-5 text-[12px] text-muted">{task.plan.map((step, index) => <li key={index}>{step}</li>)}</ol>
          )}
          {lockedTask !== undefined ? (
            <div className="mt-3 inline-flex items-center gap-1.5 text-[12px] font-medium text-pos">Locked as Task #{lockedTask.taskId.toString()} · live progress below</div>
          ) : (
            <>
              {rcDown && (
                <div className="jr-warn mt-3">
                  <b>Locking is paused: the Reactive watchdog is offline.</b> It is out of REACT ({rc?.activeSubscriptions ?? 0}/{rc?.totalSubscriptions ?? 0} subscriptions live), so it could not protect this job with failover, refunds or auto-release. Your money stays in your wallet. This unlocks by itself once the watchdog is topped up.
                </div>
              )}
              <button
                className="btn btn-sm btn-snow mt-3"
                disabled={busy || rcDown}
                onClick={() => onLock({ ...m.draft, capability: task.capability, budget: selectedBudget, picked: true })}
              >
                Lock {selectedBudget} USDC &amp; Dispatch
              </button>
              <p className="mt-1.5 text-[11px] text-muted-2">{network === "testnet"
                ? "No wallet popup: your Circle Agent Wallet approves and locks the USDC. Nothing moves until you confirm."
                : "Your wallet asks you to approve the USDC, then to lock it. Nothing moves until you confirm."}</p>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function Workspace({ chatId, onTaskCreated, onOpenTask, onExecuted, onNewTask }: { chatId: string; onTaskCreated: (id: bigint) => void; onOpenTask: (id: bigint) => void; onExecuted?: () => void; onNewTask: () => void }) {
  const { address, isConnected } = useAccount();
  const { signMessageAsync } = useSignMessage();
  const { profile } = useNetwork();
  const { openConnectModal } = useConnectModal();
  const client = usePublicClient({ chainId: profile.baseChain.id });
  const { data: usdc } = useUsdc();
  const { data: circleUser } = useCircleUserWallet();
  const sessionToken = useSessionToken(profile.agentUrl, address);
  const { data: agent } = useAgentStatus();
  const rcHealth = useReactiveMcp().data?.current;
  const tx = useTx();
  const pop = usePopover();

  const [text, setText] = useState("");
  const [files, setFiles] = useState<AttachedFile[]>([]);
  const [capability, setCapability] = useState<CapabilityId>("security-audit");
  const [capPicked, setCapPicked] = useState(false);
  const [budgetPicked, setBudgetPicked] = useState(false);
  const [customBudgetOpen, setCustomBudgetOpen] = useState(false);
  const [capFilter, setCapFilter] = useState("");
  const [budget, setBudget] = useState("");
  const [preset, setPreset] = useState<TimerPreset>("fast");
  const [copiedAddr, setCopiedAddr] = useState<string | null>(null);
  const copyAddr = (addr: string) => {
    void navigator.clipboard?.writeText(addr).then(() => {
      setCopiedAddr(addr);
      setTimeout(() => setCopiedAddr((c) => (c === addr ? null : c)), 1500);
    });
  };
  const [thread, setThread] = useState<Msg[]>(() => {
    const saved = loadChat<Msg>(profile.id, chatId);
    nextId = Math.max(nextId, ...saved.map((m) => m.id + 1));
    return saved;
  });
  useEffect(() => {
    const first = thread.find((m): m is Extract<Msg, { role: "user" }> => m.role === "user");
    const title = first ? (first.draft.text || first.draft.files[0]?.name || "New chat").split("\n")[0]! : "New chat";
    saveChat(profile.id, chatId, title, thread);
  }, [thread, profile.id, chatId]);
  const [thinking, setThinking] = useState(false);
  const lockInFlight = useRef(false);
  const [focused, setFocused] = useState(false);
  const [notice, setNotice] = useState("");
  const [toast, setToast] = useState<{ id: number; text: string } | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showToast = (text: string) => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToast({ id: Date.now(), text });
    toastTimer.current = setTimeout(() => setToast(null), 3200);
  };
  useEffect(() => { if (tx.error) showToast(tx.error); }, [tx.error]); // eslint-disable-line react-hooks/exhaustive-deps
  const [dragging, setDragging] = useState(false);
  const [shuffle, setShuffle] = useState(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const budgets = profile.id === "testnet"
    ? ["1", "2", "5", "10"].map((value) => ({ v: value, label: `${value} USDC` }))
    : profile.budgetPresets.map((value, index) => ({
      v: profile.id === "mainnet" ? value.toFixed(2) : String(value),
      label: `${profile.id === "mainnet" ? value.toFixed(2) : value} USDC · ${["Fast", "Standard", "Deep"][index]}`,
    }));

  const cap = capabilityById(capability);
  const primary = profile.primaryAgent ?? agent?.agents?.primary ?? "";
  const backup = profile.backupAgent ?? agent?.agents?.backup ?? "";
  const budgetNum = Number(budget);
  const validBudget = isValidBudgetValue(budget);
  const tier = profile.tiers[profile.tierIndexForBudget(validBudget ? budgetNum : 0)];
  const busy = thinking || !!tx.pending;

  useEffect(() => { bottom.current?.scrollIntoView({ behavior: "smooth", block: "end" }); }, [thread.length, thinking]);
  useEffect(() => {
    const onPrefill = (event: Event) => {
      const detail = (event as CustomEvent<{ prompt?: string }>).detail;
      if (!detail?.prompt) return;
      setText(detail.prompt);
      textarea.current?.focus();
    };
    window.addEventListener("snowmoon:prefill-prompt", onPrefill);
    return () => window.removeEventListener("snowmoon:prefill-prompt", onPrefill);
  }, []);
  useEffect(() => {
    const el = textarea.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 260)}px`;
  }, [text]);
  useEffect(() => {
    setBudget("");
    setBudgetPicked(false);
    setCustomBudgetOpen(false);
  }, [profile.id, profile.budgetPresets]);

  const push = (m: NewMsg) => setThread((t) => [...t, { ...m, id: nextId++ } as Msg]);

  async function addFiles(list: FileList | File[]) {
    setNotice("");
    const incoming = [...list];
    const next: AttachedFile[] = [];
    for (const f of incoming) {
      if (files.length + next.length >= MAX_FILES) { showToast(`Up to ${MAX_FILES} files per task.`); break; }
      if (f.size > MAX_FILE_BYTES) { showToast(`${f.name} is over 200 KB. Link it on GitHub instead; the worker fetches it.`); continue; }
      next.push(await readAttachedFile(f));
    }
    setFiles((cur) => [...cur, ...next.filter((n) => !cur.some((c) => c.name === n.name))]);
  }

  function onTextChange(v: string) {
    setText(v);
    setNotice("");
    const at = /(^|\s)@([\w-]*)$/.exec(v);
    if (at) { setCapFilter(at[2] ?? ""); pop.setOpen("cap"); }
    else if (pop.open === "cap" && capFilter) { setCapFilter(""); pop.setOpen(null); }
  }

  function pickCapability(id: CapabilityId) {
    setCapPicked(true);
    setCapability(id);
    setText((t) => t.replace(/(^|\s)@[\w-]*$/, "$1"));
    setCapFilter("");
    pop.setOpen(null);
    textarea.current?.focus();
  }

  /** The newest task of this chat that is still executing on-chain (0 open, 1 primary working, 2 reassigned to backup). */
  const { data: chainTasks } = useTasks();
  const liveTask = useMemo(() => {
    for (let i = thread.length - 1; i >= 0; i--) {
      const m = thread[i]!;
      if (m.role !== "task") continue;
      if (!chainTasks) return { id: m.taskId, status: 0 };
      const t = chainTasks?.tasks.find((x) => x.id === m.taskId);
      if (!t) continue;
      if (Number(t.status) <= 2) return { id: m.taskId, status: Number(t.status) };
    }
    return null;
  }, [thread, chainTasks]);
  const [stopped, setStopped] = useState<Record<string, true>>({});
  const [stopping, setStopping] = useState(false);
  const chatAbort = useRef<AbortController | null>(null);
  const paused = useRef<{ draft: Draft; extra?: { target?: string; chain?: string; budget?: string }; cctp?: CctpFields } | null>(null);
  const stopHandled = !!liveTask && (!!stopped[liveTask.id.toString()] || liveTask.status === 2);

  async function stopLive() {
    if (thinking && chatAbort.current) { chatAbort.current.abort(); return; }
    if (!liveTask || stopHandled || stopping) return;
    setStopping(true);
    try {
      const res = await fetch(`${profile.agentUrl}/tasks/${liveTask.id}/stop`, { method: "POST" });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(body.error ?? `agent responded ${res.status}`);
      setStopped((s) => ({ ...s, [liveTask.id.toString()]: true }));
    } catch (e) {
      showToast(`Stop failed: ${errorMessage(e)}`);
    } finally {
      setStopping(false);
    }
  }

  async function runChat(d: Draft, extra?: { target?: string; chain?: string; budget?: string }, cctp?: CctpFields) {
    const promptBudget = explicitPromptBudget(d.text);
    const draftBudget = d.budget ? normalizeBudgetValue(d.budget) : undefined;
    const extraBudget = extra?.budget ? budgetFieldValue(extra.budget) : undefined;
    if (promptBudget && !promptBudget.valid) {
      setBudget(promptBudget.value);
      setBudgetPicked(true);
      setCustomBudgetOpen(true);
      setNotice(BUDGET_VALIDATION_NOTE);
      showToast(BUDGET_VALIDATION_NOTE);
      return;
    }
    if (!promptBudget && d.budget && !draftBudget?.valid) {
      setBudget(draftBudget?.value ?? d.budget);
      setBudgetPicked(true);
      setCustomBudgetOpen(true);
      setNotice(BUDGET_VALIDATION_NOTE);
      showToast(BUDGET_VALIDATION_NOTE);
      return;
    }
    if (!promptBudget && !d.budget && extra?.budget && !extraBudget?.valid) {
      setBudget(extraBudget?.value ?? extra.budget);
      setBudgetPicked(true);
      setCustomBudgetOpen(true);
      setNotice(BUDGET_VALIDATION_NOTE);
      showToast(BUDGET_VALIDATION_NOTE);
      return;
    }
    const requestBudget = promptBudget?.value ?? draftBudget?.value ?? extraBudget?.value;
    setNotice("");
    setThinking(true);
    const ac = new AbortController();
    chatAbort.current = ac;
    paused.current = null;
    try {
      const history = thread.flatMap((m) =>
        m.role === "user"
          ? [{ role: "user", content: m.draft.text || m.draft.files.map((f) => f.name).join(", ") }]
          : m.role === "assistant" ? [{ role: "assistant", content: m.data.reply }] : [],
      ).slice(-6);
      const message = encodeSpec(d.capability, d.text, d.files).replace(/^\[snowmoon:[^\]]+\]\s*/, "");
      const res = await fetch(`${profile.agentUrl}/chat`, {
        method: "POST",
        signal: ac.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ capability: d.capability, message, history, ...(address ? { owner: address } : {}), ...(extra ?? {}), ...(cctp ? { cctp } : {}), ...(requestBudget ? { budget: requestBudget } : {}) }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error((body as { error?: string }).error ?? `agent responded ${res.status}`);
      const result = body as ChatResponse;
      const returnedBudgetValue = result.fields?.budget || result.task?.recommendedBudget;
      const returnedBudget = returnedBudgetValue ? budgetFieldValue(returnedBudgetValue) : undefined;
      const resolvedBudget = promptBudget?.value ?? requestBudget ?? returnedBudget?.value ?? "";
      const invalidReturnedBudget = !promptBudget && !requestBudget && returnedBudget && !returnedBudget.valid;
      const resolvedDraft = { ...d, budget: invalidReturnedBudget ? returnedBudget.value : resolvedBudget };
      const response = result.fields && resolvedBudget
        ? { ...result, fields: { ...result.fields, budget: resolvedBudget } }
        : result;
      if (resolvedDraft.budget) {
        setBudget(resolvedDraft.budget);
        setBudgetPicked(true);
        setCustomBudgetOpen(!budgets.some((item) => Number(item.v) === Number(resolvedDraft.budget)));
      }
      if (invalidReturnedBudget) {
        setNotice(BUDGET_VALIDATION_NOTE);
        showToast(BUDGET_VALIDATION_NOTE);
      }
      if (resolvedDraft.budget !== d.budget) {
        setThread((current) => current.map((item) =>
          item.role === "user" && item.draft === d ? { ...item, draft: resolvedDraft } : item,
        ));
      }
      if (result.intent === "ACTIONABLE_TASK" && result.task) {
        setCapability(result.task.capability);
        setCapPicked(true);
      }
      push({ role: "assistant", data: response, draft: resolvedDraft });
    } catch (e) {
      if (ac.signal.aborted) {
        paused.current = { draft: d, extra, cctp };
        push({ role: "error", text: "[Stop] Paused before escrow lock. Nothing was sent on-chain and no USDC moved. Type \"continue\" to resume from here." });
      } else showToast(`Chat failed: ${errorMessage(e)}`);
    } finally {
      chatAbort.current = null;
      setThinking(false);
    }
  }

  function taskProblem(d: Draft): string {
    const spec = d.spec ?? encodeSpec(d.capability, d.text, d.files);
    if (!profile.escrowAddress || !profile.usdcAddress) return "Contract addresses are not configured.";
    if (!isConnected) return "connect";
    if (!isAddress(primary)) return "Primary worker address is invalid (Settings → Worker routing).";
    if (backup && !isAddress(backup)) return "Backup worker address is invalid.";
    if (backup && backup.toLowerCase() === primary.toLowerCase()) return "Primary and backup workers must differ.";
    if (!isValidBudgetValue(d.budget)) return BUDGET_VALIDATION_NOTE;
    const amount = Number(d.budget);
    if (spec.length > MAX_SPEC_CHARS) return `This task is ${spec.length.toLocaleString()} characters; on-chain specs are capped at ${MAX_SPEC_CHARS.toLocaleString()}. Link large code on GitHub instead.`;
    if (profile.id === "testnet" && !circleUser?.wallet) return "Set up your Circle Agent Wallet before locking a testnet task.";
    if (profile.id === "testnet") {
      const balance = circleUser?.balances["base-sepolia"]?.usdc;
      if (balance !== undefined && Number(balance) < amount) return `Insufficient Circle wallet balance (${balance} USDC). Claim USDC from the Circle faucet.`;
    } else if (usdc && usdc.balance < parseUnits(d.budget, USDC_DECIMALS)) {
      return `Insufficient balance (${formatUsdc(usdc.balance)} USDC).${profile.canMint ? " Use “Mint 1,000 Test USDC” first." : ""}`;
    }
    return "";
  }

  async function lockTask(d: Draft, lockId?: string) {
    if (lockInFlight.current) { showToast("Your confirmation is already being processed. Nothing extra will be sent."); return; }
    lockInFlight.current = true;
    setThinking(true);
    try { await lockTaskOnce(d, lockId); } finally { lockInFlight.current = false; setThinking(false); }
  }

  async function lockTaskOnce(d: Draft, lockId?: string) {
    const problem = taskProblem(d);
    if (problem === "connect") { openConnectModal?.(); return; }
    if (problem) {
      if (problem === BUDGET_VALIDATION_NOTE) setNotice(problem);
      showToast(problem);
      return;
    }
    if (reactiveOffline(rcHealth)) { showToast("The Reactive watchdog is offline right now, so locking is paused. Nothing was sent."); return; }
    const amount = parseUnits(d.budget, USDC_DECIMALS);
    const timers = TIMER_PRESETS[preset];
    if (profile.id === "testnet") {
      if (!address) { openConnectModal?.(); return; }
      try {
        const result = await postCircleExec(profile.agentUrl, address, "lock", {
          primary, backup: backup || zeroAddress, amount: amount.toString(),
          heartbeat: String(timers.heartbeat),
          execution: String(d.spec ? Math.max(timers.execution, 1800) : timers.execution),
          review: String(timers.review), target: d.spec ?? encodeSpec(d.capability, d.text, d.files),
        }, signMessageAsync, lockId ?? `lock-${crypto.randomUUID()}`);
        if (result.duplicate && thread.some((m) => m.role === "task" && m.taskId === BigInt(String(result.taskId)))) return;
        const id = BigInt(String(result.taskId));
        const txs = result.txs as { create?: string } | undefined;
        if (!txs?.create) throw new Error("Agent did not return a verified task transaction.");
        push({ role: "task", taskId: id, hash: txs.create, draft: d });
        onTaskCreated(id);
        onExecuted?.();
      } catch (e) { showToast(`Circle task lock failed: ${errorMessage(e)}`); }
      return;
    }
    if (!usdc || usdc.allowance < amount) {
      const ok = await tx.send("Approving USDC…", { address: profile.usdcAddress!, abi: usdcAbi, functionName: "approve", args: [profile.escrowAddress!, amount] });
      if (!ok) { showToast(`Approval failed: ${tx.error || "rejected"}`); return; }
    }
    const hash = await tx.send("Locking USDC in escrow…", {
      address: profile.escrowAddress!,
      abi: escrowAbi,
      functionName: "createTask",
      args: [primary as Address, (backup || zeroAddress) as Address, amount, BigInt(timers.heartbeat), BigInt(d.spec ? Math.max(timers.execution, 1800) : timers.execution), BigInt(timers.review), d.spec ?? encodeSpec(d.capability, d.text, d.files)],
    });
    if (!hash) { showToast("The escrow transaction did not go through. Check your wallet and try again."); return; }
    try {
      const receipt = await client!.getTransactionReceipt({ hash });
      const [ev] = parseEventLogs({ abi: escrowAbi, eventName: "TaskCreated", logs: receipt.logs });
      const id = ev?.args.taskId;
      if (id !== undefined) {
        push({ role: "task", taskId: id, hash, draft: d });
        onTaskCreated(id);
        onExecuted?.();
      }
    } catch (e) {
      showToast(`Task locked (${hash.slice(0, 10)}…) but its id could not be read: ${errorMessage(e)}`);
    }
  }

  async function lockCctp(d: Draft, fee: string, fields: CctpFields, lockId: string) {
    if (lockInFlight.current) { showToast("Your confirmation is already being processed. Nothing extra will be sent."); return; }
    lockInFlight.current = true;
    setThinking(true);
    try {
      const res = await fetch(`${profile.agentUrl}/cctp/preflight`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...fields, owner: address }) });
      const pf = (await res.json().catch(() => ({}))) as CrossChainPreflight & { error?: string };
      if (!res.ok) throw new Error(pf.error ?? `agent responded ${res.status}`);
      if (!pf.ok || !pf.specText) {
        const fail = pf.checks?.find((c) => c.status === "fail");
        showToast(`Pre-flight changed and now blocks this: ${fail ? `${fail.label}: ${fail.detail}` : "re-run it"}. Nothing was locked.`);
        return;
      }
      await lockTaskOnce({ ...d, budget: fee, spec: pf.specText, picked: true }, lockId);
    } catch (e) {
      showToast(`Pre-flight failed: ${errorMessage(e)}`);
    } finally {
      lockInFlight.current = false;
      setThinking(false);
    }
  }

  const walletGate = !isConnected
    ? "connect"
    : profile.id === "testnet" && !circleUser?.wallet && circleUser !== undefined
      ? "setup"
      : profile.id === "testnet" && circleUser?.wallet && !sessionToken
        ? "signin"
        : null;
  const openWalletGate = () => {
    if (walletGate === "connect") openConnectModal?.();
    else if (walletGate === "setup") window.dispatchEvent(new CustomEvent("snowmoon:open-circle-setup"));
    else if (walletGate === "signin") window.dispatchEvent(new CustomEvent("snowmoon:sign-in"));
  };

  async function submit() {
    if (busy) return;
    if (walletGate) { openWalletGate(); return; }
    const prompt = text.trim();
    if (!prompt && !files.length) return;
    if (liveTask) { showToast(stopHandled ? `Task #${liveTask.id} is being finished by the Backup Agent. You can send a new task once it is delivered.` : `Task #${liveTask.id} is still running. Wait for it to finish or press Stop first.`); return; }
    const promptBudget = explicitPromptBudget(prompt);
    const composerBudget = budgetPicked ? normalizeBudgetValue(budget) : undefined;
    if (promptBudget && !promptBudget.valid) {
      setBudget(promptBudget.value);
      setBudgetPicked(true);
      setCustomBudgetOpen(true);
      setNotice(BUDGET_VALIDATION_NOTE);
      showToast(BUDGET_VALIDATION_NOTE);
      return;
    }
    if (!promptBudget && budgetPicked && !composerBudget?.valid) {
      setCustomBudgetOpen(true);
      setNotice(BUDGET_VALIDATION_NOTE);
      showToast(BUDGET_VALIDATION_NOTE);
      return;
    }
    const selectedBudget = promptBudget?.value ?? composerBudget?.value ?? "";
    if (promptBudget) {
      setBudget(selectedBudget);
      setBudgetPicked(true);
      setCustomBudgetOpen(!budgets.some((item) => Number(item.v) === Number(selectedBudget)));
    }
    const d: Draft = {
      text: prompt,
      files,
      capability,
      budget: selectedBudget,
      picked: capPicked || !!selectedBudget,
    };
    setNotice("");
    if (/^\s*(continue|resume)\s*[.!]?\s*$/i.test(d.text) && !d.files.length && paused.current) {
      const p = paused.current;
      push({ role: "user", draft: d, mode: "chat" });
      setText("");
      await runChat(p.draft, p.extra, p.cctp);
      return;
    }
    push({ role: "user", draft: d, mode: "chat" });
    setText("");
    setFiles([]);
    await runChat(d);
  }

  async function intakeContinue(draft: Draft, answers: { target?: string; chain?: string; budget?: string }) {
    if (busy) return;
    const prior: { target?: string; chain?: string; budget?: string } = {};
    for (const line of draft.text.match(/\[intake answers\][^\n]*/g) ?? []) {
      for (const part of line.replace("[intake answers]", "").split(" · ")) {
        const hit = /^\s*(target|chain|budget):\s*(.+?)\s*$/.exec(part);
        if (hit) prior[hit[1] as "target" | "chain" | "budget"] = hit[2]!.replace(/\s*USDC$/i, "");
      }
    }
    const promptBudget = explicitPromptBudget(draft.text);
    const rawBudget = answers.budget || prior.budget || draft.budget;
    const intakeBudget = rawBudget ? budgetFieldValue(rawBudget) : undefined;
    if (promptBudget && !promptBudget.valid) {
      setBudget(promptBudget.value);
      setBudgetPicked(true);
      setCustomBudgetOpen(true);
      setNotice(BUDGET_VALIDATION_NOTE);
      showToast(BUDGET_VALIDATION_NOTE);
      return;
    }
    if (!promptBudget && rawBudget && !intakeBudget?.valid) {
      setBudget(intakeBudget?.value ?? rawBudget);
      setBudgetPicked(true);
      setCustomBudgetOpen(true);
      setNotice(BUDGET_VALIDATION_NOTE);
      showToast(BUDGET_VALIDATION_NOTE);
      return;
    }
    const selectedBudget = promptBudget?.value ?? intakeBudget?.value ?? "";
    const params = {
      ...prior,
      ...Object.fromEntries(Object.entries(answers).filter(([, v]) => v)),
      ...(selectedBudget ? { budget: selectedBudget } : {}),
    } as { target?: string; chain?: string; budget?: string };
    const bits = [params.target && `target: ${params.target}`, params.chain && `chain: ${params.chain}`, params.budget && `budget: ${params.budget} USDC`].filter(Boolean).join(" · ");
    const d: Draft = { ...draft, budget: selectedBudget || draft.budget, text: `${draft.text.replace(/\n*\[intake answers\][^\n]*/g, "")}

[intake answers] ${bits}`, picked: true };
    if (d.budget) {
      setBudget(d.budget);
      setBudgetPicked(true);
      setCustomBudgetOpen(!budgets.some((item) => Number(item.v) === Number(d.budget)));
    }
    setNotice("");
    push({ role: "user", draft: d, mode: "chat" });
    await runChat(d, params);
  }

  function onKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void submit(); }
  }

  function onDrop(e: DragEvent) {
    e.preventDefault();
    setDragging(false);
    if (e.dataTransfer.files.length) void addFiles(e.dataTransfer.files);
  }

  function applySuggestion(id: CapabilityId) {
    setCapability(id);
    setCapPicked(true);
    const c = capabilityById(id);
    if (id === "security-audit") setText(SAMPLE_CONTRACT);
    else if (id === "data-extraction") setText(`${c.chip}:\n{"token":{"symbol":"USDC","decimals":6,"chainId":${profile.baseChain.id},"address":"${profile.usdcAddress ?? "0x…"}"},"fees":{"protocol":"0%","gasToken":"ETH"}}`);
    else setText(c.chip);
    textarea.current?.focus();
  }

  const empty = thread.length === 0;
  const userTransferMode = (index: number, draft: Draft) => {
    const response = thread.slice(index + 1).find((item) => item.role === "assistant");
    if (response?.role === "assistant" && (response.data.intent === "DIRECT_TRANSFER" || response.data.intent === "CROSS_CHAIN_BRIDGE")) return response.data.intent;
    return transferPromptMode(draft.text);
  };
  const pendingTransferMode = [...thread].reverse().find((item) => item.role === "user");
  const pendingIsTransfer = pendingTransferMode?.role === "user" && transferPromptMode(pendingTransferMode.draft.text) !== null;
  const compact = !empty && !focused && !text.trim() && !files.length && !pop.open && !dragging;
  useEffect(() => {
    document.documentElement.dataset.chat = empty ? "off" : "on";
    return () => { document.documentElement.dataset.chat = "off"; };
  }, [empty]);
  const caps = CAPABILITIES.filter((c) => !capFilter || c.label.toLowerCase().includes(capFilter.toLowerCase()) || c.id.includes(capFilter.toLowerCase()));
  const sendLabel = "Chat with SnowMoon Omni — USDC locks only when you confirm";

  return (
    <div className={`canvas ${empty ? "is-empty" : "has-thread"}`}>
      {toast && <div key={toast.id} className="app-toast" role="alert">{toast.text}</div>}
      {empty ? (
        <div className="canvas-hero">
          <h1 className="hero-title">What should SnowMoon execute?</h1>
          <p className="mt-1 text-xs text-muted-2">AI reasons. Code enforces. Reactive monitors &amp; reacts.</p>
        </div>
      ) : (
        <div className="thread" role="log" aria-live="polite">
          {thread.map((m, index) =>
            m.role === "user" ? (
              <div key={m.id} className="bubble-user">
                <div className="mb-1 flex flex-wrap items-center justify-end gap-1.5">
                  {userTransferMode(index, m.draft)
                    ? <span className="badge">{userTransferMode(index, m.draft) === "DIRECT_TRANSFER" ? "Direct Transfer" : "Cross-Chain Bridge"}</span>
                    : m.draft.picked && <span className="badge">{capabilityById(m.draft.capability).label}</span>}
                  {m.draft.picked && m.draft.budget && <span className="badge">{m.draft.budget} USDC</span>}
                </div>
                {m.draft.text && <div className={`bubble-text whitespace-pre-wrap break-words ${/[{};]\s*$/m.test(m.draft.text) && m.draft.text.includes("\n") ? "is-code" : ""}`}>{m.draft.text}</div>}
                {m.draft.files.length > 0 && (
                  <div className="mt-1.5 flex flex-wrap justify-end gap-1.5">{m.draft.files.map((f) => <span key={f.name} className="badge mono !font-normal"><Icon name="clip" size={11} /> {f.name}</span>)}</div>
                )}
              </div>
            ) : m.role === "assistant" ? (
              <AssistantBubble key={m.id} m={m} lockedTask={lockedTaskFor(thread, m.id)} busy={busy} network={profile.id} onLock={(d) => void lockTask(d)} onIntake={(d, p) => void intakeContinue(d, p)} onCctpRecheck={(d, f) => void runChat(d, undefined, f)} onCctpLock={(d, fee, f) => void lockCctp(d, fee, f, `card-${chatId}-${m.id}`)} />
            ) : m.role === "task" ? (
              <ChatTask key={m.id} taskId={BigInt(m.taskId)} lockHash={m.hash} capability={m.draft.capability} budget={m.draft.budget} isLast={!thread.slice(thread.indexOf(m) + 1).some((x) => x.role === "task")} onOpenTerminal={onOpenTask} onNewTask={onNewTask} />
            ) : (
              <div key={m.id} className="ai-card !border-[color:var(--neg-border)] text-[13px] text-neg">{m.text}</div>
            ),
          )}
          {(thinking || tx.pending) && (
            <div className="ai-card flex items-center gap-2.5 text-[13px] text-muted">
              <span className="typing"><i /><i /><i /></span>
              {tx.pending ?? (pendingIsTransfer ? "Checking your transfer: chains, balances, gas and recipient…" : `NEAR AI is checking your ${cap.label.toLowerCase()} input…`)}
            </div>
          )}
          <div ref={bottom} />
        </div>
      )}

      <div className={`composer-wrap ${compact ? "is-compact" : ""}`}>
        <div
          className="composer-shell"
          ref={pop.ref}
          onFocus={() => setFocused(true)}
          onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(false); }}
          onMouseDown={(e) => { if (compact && !(e.target as HTMLElement).closest("button")) { e.preventDefault(); textarea.current?.focus(); } }}
        >
          <div
            className={`composer ${dragging ? "dragging" : ""}`}
            onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
          >
            {files.length > 0 && (
              <div className="mb-2 flex flex-wrap gap-1.5">
                {files.map((f) => (
                  <span key={f.name} className="file-chip">
                    <Icon name="clip" size={12} />
                    <span className="mono">{f.name}</span>
                    <span className="text-muted-2">{f.content.split("\n").length} lines</span>
                    <button aria-label={`Remove ${f.name}`} onClick={() => setFiles((cur) => cur.filter((c) => c.name !== f.name))}><Icon name="close" size={11} /></button>
                  </span>
                ))}
              </div>
            )}
            <textarea
              ref={textarea}
              rows={1}
              value={text}
              spellCheck={false}
              readOnly={!!walletGate}
              onMouseDown={(e) => { if (walletGate) { e.preventDefault(); openWalletGate(); } }}
              onChange={(e) => onTextChange(e.target.value)}
              onKeyDown={onKey}
              placeholder={
                walletGate === "connect"
                  ? "Connect your wallet first…"
                  : walletGate === "setup"
                    ? "Set up your Circle Agent Wallet first…"
                    : walletGate === "signin"
                      ? "Sign in once with your wallet to start…"
                    : empty ? "Ask SnowMoon to audit, review or research anything…" : "Reply or refine…"
              }
              aria-label="Task prompt"
            />
            {notice && <div className="mt-1 text-[11px] text-neg" role="alert">{notice}</div>}
            <div className="composer-bar">
              <input ref={fileInput} type="file" multiple accept={ACCEPT} className="hidden" onChange={(e) => { if (e.target.files) void addFiles(e.target.files); e.target.value = ""; }} />
              <button className="icon-btn" title="Attach .sol .rs .ts .js .py .md files" aria-label="Attach files" onClick={() => fileInput.current?.click()}><Icon name="plus" size={18} /></button>
              <div className="composer-tray !p-0">
                <div className="relative">
                  <button className="tray-btn" aria-haspopup="menu" aria-expanded={pop.open === "cap"} onClick={() => { setCapFilter(""); pop.setOpen(pop.open === "cap" ? null : "cap"); }}>
                    <Icon name={capPicked ? cap.icon : "dots"} size={14} /> {capPicked ? cap.label : "Select Job Type"}
                  </button>
                  {pop.open === "cap" && (
                    <div className={`popover ${empty ? "popover-down" : ""}`} role="menu">
                      <div className="px-2.5 pb-1 pt-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-2">Capability{capFilter ? ` · @${capFilter}` : ""}</div>
                      {caps.map((c) => (
                        <button key={c.id} role="menuitemradio" aria-checked={c.id === capability} className={`menu-item ${capPicked && c.id === capability ? "active" : ""}`} onClick={() => pickCapability(c.id)}>
                          <Icon name={c.icon} size={15} /> <span>{c.label}</span>
                        </button>
                      ))}
                      {!caps.length && <div className="px-2.5 py-2 text-xs text-muted">No capability matches “{capFilter}”.</div>}
                    </div>
                  )}
                </div>
                <div className="relative">
                  <button className="tray-btn" aria-expanded={pop.open === "settings"} onClick={() => pop.setOpen(pop.open === "settings" ? null : "settings")}>
                    <Icon name="gear" size={14} /> Worker Routing
                  </button>
                  {pop.open === "settings" && (
                    <div className={`popover ${empty ? "popover-down" : ""} !min-w-[320px] p-3`}>
                      <div className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-muted-2">Worker routing</div>
                      <label className="label">Primary worker</label>
                      <div className="field mono !text-xs flex items-center justify-between gap-2" title={primary}>
                        <span className="truncate">{primary || "—"}</span>
                        {primary && <button type="button" className="addr-copy" onClick={() => copyAddr(primary)} aria-label="Copy primary worker address" title="Copy address"><Icon name={copiedAddr === primary ? "check" : "copy"} size={12} /></button>}
                      </div>
                      <label className="label mt-2.5">Backup worker</label>
                      <div className="field mono !text-xs flex items-center justify-between gap-2" title={backup || "empty = refund on failure"}>
                        <span className="truncate">{backup || "empty = refund on failure"}</span>
                        {backup && <button type="button" className="addr-copy" onClick={() => copyAddr(backup)} aria-label="Copy backup worker address" title="Copy address"><Icon name={copiedAddr === backup ? "check" : "copy"} size={12} /></button>}
                      </div>
                      <p className="mt-2 text-[11px] text-muted-2">Railway Primary &amp; Backup wallets · read-only</p>
                    </div>
                  )}
                </div>
              </div>
              <div className="ml-auto flex items-center gap-1.5">
                <div className="relative">
                  <button className="ghost-btn" aria-haspopup="menu" aria-expanded={pop.open === "budget"} onClick={() => pop.setOpen(pop.open === "budget" ? null : "budget")} title={profile.id === "testnet" ? `${budget || "Amount"} USDC · ${TIMER_PRESETS[preset].label}` : `${tier.label} · ${tier.model} · ${TIMER_PRESETS[preset].label}`}>
                    <Icon name="dots" size={13} /> {budgetPicked && budget ? profile.id === "testnet" ? `${budget} USDC` : `${budget} USDC · ${tier.label.split(" ")[0]}` : "Amount"} <Icon name="chevron" size={12} />
                  </button>
                  {pop.open === "budget" && (
                    <div className={`popover popover-right ${empty ? "popover-down" : ""} !min-w-[270px] p-3`}>
                      <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-2">{profile.id === "testnet" ? "Budget" : "Budget → NEAR AI model"}</div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {budgets.map((b) => {
                          const t = profile.tiers[profile.tierIndexForBudget(Number(b.v))];
                          return profile.id === "testnet" ? (
                            <button key={b.v} className={`pill ${budget === b.v ? "pill-on" : ""}`} onClick={() => { setBudget(b.v); setBudgetPicked(true); setCustomBudgetOpen(false); setNotice(""); }}>{b.label}</button>
                          ) : (
                            <button key={b.v} className={`menu-item ${budget === b.v ? "active" : ""}`} onClick={() => { setBudget(b.v); setBudgetPicked(true); setNotice(""); }}>
                              <span className="flex-1 text-left">{b.label}</span><span className="mono text-[11px] text-muted-2">{t.model}</span>
                            </button>
                          );
                        })}
                        {profile.id === "testnet" && (
                          <button className={`pill !px-2.5 ${customBudgetOpen ? "pill-on" : ""}`} onClick={() => setCustomBudgetOpen((open) => !open)} title="Custom amount" aria-label="Custom USDC budget">
                            <Icon name="pencil" size={12} /> Custom
                          </button>
                        )}
                      </div>
                      {profile.id === "testnet" ? (
                        <div className={`overflow-hidden transition-all duration-200 ${customBudgetOpen ? "mt-2 max-h-12 opacity-100" : "max-h-0 opacity-0"}`}>
                          <input className="field num !w-full !rounded-full !px-3 !py-1.5 !text-xs" inputMode="decimal" value={budget} onChange={(e) => { setBudget(e.target.value.trim()); setBudgetPicked(true); setNotice(""); }} aria-label="Custom USDC budget" placeholder="Amount in USDC" />
                        </div>
                      ) : <label className="mt-2 flex items-center gap-2 px-2.5 text-xs text-muted">
                        Custom
                        <input className="field num !w-24 !rounded-full !px-3 !py-1 !text-xs" inputMode="decimal" value={budget} onChange={(e) => { setBudget(e.target.value.trim()); setBudgetPicked(true); setNotice(""); }} aria-label="Custom USDC budget" />
                        USDC
                      </label>}
                      <div className="mb-1.5 mt-3 text-[11px] font-semibold uppercase tracking-wide text-muted-2">Timers</div>
                      <div className="flex gap-1.5 px-1">
                        {(Object.keys(TIMER_PRESETS) as TimerPreset[]).map((k) => (
                          <button key={k} className={`pill ${preset === k ? "pill-on" : ""}`} onClick={() => setPreset(k)}>{TIMER_PRESETS[k].label}</button>
                        ))}
                      </div>
                      <p className="mt-2 px-1 text-[11px] text-muted-2">{TIMER_PRESETS[preset].detail}</p>
                    </div>
                  )}
                </div>
                {(thinking || (!!liveTask && !stopHandled)) ? (
                  <button
                    className="send-btn stop-btn"
                    disabled={stopping || (!thinking && stopHandled)}
                    onClick={() => void stopLive()}
                    aria-label="Stop"
                    title={thinking ? "Stop — pause before anything is locked" : stopHandled
                      ? (liveTask!.status === 2 ? `Task #${liveTask!.id} was handed to the Backup Agent by Reactive; it finishes from the saved checkpoint` : `Primary Agent stopped on task #${liveTask!.id}. Reactive is detecting the missed heartbeat and will fail over to the Backup Agent`)
                      : `Stop task #${liveTask!.id}: halts the Primary Agent. Reactive detects the missed heartbeat and the Backup Agent finishes from the saved checkpoint`}
                  >
                    <Icon name="stop" size={14} />
                  </button>
                ) : (
                  <button className="send-btn" disabled={busy || (!text.trim() && !files.length)} onClick={() => void submit()} aria-label="Send" title={sendLabel}>
                    <Icon name="send" size={16} />
                  </button>
                )}
              </div>
            </div>
          </div>

        </div>



        {empty && (
          <div className="suggest-row">
            <div className="suggest-track">
              {[...CAPABILITIES.slice(shuffle), ...CAPABILITIES.slice(0, shuffle)].map((c) => (
                <button key={c.id} className="suggest-chip" onClick={() => applySuggestion(c.id)}>
                  <Icon name={c.icon} size={14} /> {c.chip}
                </button>
              ))}
            </div>
            <button className="icon-btn flex-none" aria-label="Shuffle suggestions" title="Shuffle" onClick={() => setShuffle((n) => (n + 2) % CAPABILITIES.length)}>
              <Icon name="shuffle" size={15} />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
