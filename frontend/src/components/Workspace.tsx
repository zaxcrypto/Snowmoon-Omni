"use client";

import { useConnectModal } from "@rainbow-me/rainbowkit";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import ReactMarkdown from "react-markdown";
import { AutomationTree, detectArmedRule } from "./AutomationTree";
import remarkGfm from "remark-gfm";
import { isAddress, parseEventLogs, parseUnits, zeroAddress, type Address } from "viem";
import { useAccount, usePublicClient } from "wagmi";
import { useSignMessage } from "@/lib/walletChain";
import { sessionPost, useSessionToken } from "@/lib/session";
import { escrowAbi, usdcAbi } from "@/lib/abi";
import {
  CAPABILITIES,
  MAX_SPEC_CHARS,
  capabilityById,
  encodeSpec,
  automationPromptIntent,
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
import { ClaudeIcon, OpenAiIcon, GeminiIcon, CursorIcon } from "./BrandIcons";
import { UsdcLogo } from "./BrandLogos";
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

interface AutomationPlan {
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

interface ChatResponse {
  intent: "CHAT" | "CONVERSATION" | "ACTIONABLE_TASK" | "INCOMPLETE" | "CROSS_CHAIN" | "AUTOMATION_CONFIRM" | TransferMode;
  automation?: AutomationPlan;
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

// Module-level terminal-state bus: AutomationTree instances (inside AssistantBubble) report rule completion here.
const ruleTerminalListeners = new Set<(rid: string, terminal: boolean) => void>();
function emitRuleTerminal(rid: string, terminal: boolean): void {
  for (const fn of ruleTerminalListeners) fn(rid, terminal);
}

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

const SLASH_COMMANDS = [
  { id: "bridge", label: "/bridge", desc: "Cross-chain USDC bridge — Base Sepolia ⇄ Unichain Sepolia via CCTP V2", icon: "shuffle", capability: null },
  { id: "transfer", label: "/transfer", desc: "Direct same-chain send — USDC, ETH, or lREACT", icon: "send", capability: null },
  { id: "audit", label: "/audit", desc: "Smart contract & GitHub repository audit", icon: "shield", capability: "security-audit" },
  { id: "security", label: "/security", desc: "Deep contract & Reactive subscription security analysis", icon: "search", capability: "analysis" },
  { id: "automate", label: "/automate", desc: "Create a Set-It-and-Forget-It wallet rule", icon: "bolt", capability: null },
  { id: "status", label: "/status", desc: "Live wallet balances, watchdog health, or task status", icon: "pulse", capability: null },
] as const;
type SlashId = (typeof SLASH_COMMANDS)[number]["id"];

const JUDGE_PRESETS = [
  { id: "sweep", label: "Auto-sweep excess > 1 USDC Base → Unichain", prompt: "Auto-sweep excess > 1 USDC from Base to Unichain" },
  { id: "split", label: "Split deposit: 30% Base · 70% Unichain", prompt: "Split incoming deposit: keep 30% Base, bridge 70% to Unichain" },
  { id: "failover", label: "Simulate halt · verify Lasna failover", prompt: "Simulate Primary Agent halt & verify Reactive Lasna failover by bridging 0.15 USDC from Base Sepolia to Unichain Sepolia" },
  { id: "bridge", label: "Bridge 0.15 USDC Base → Unichain", prompt: "Bridge 0.15 USDC from Base Sepolia to Unichain Sepolia" },
  { id: "threshold", label: "Balance > 5 USDC? bridge excess", prompt: "When my balance passes 5 USDC, bridge the excess to Unichain" },
] as const;

/** The trailing `/fragment` being typed at the end of the input, if any. */
function slashFragment(text: string): string | null {
  const m = /(?:^|\s)\/([a-z]*)$/.exec(text);
  return m ? m[1]! : null;
}
let nextId = 1;

function usePopover() {
  const [open, setOpen] = useState<null | "cap" | "budget" | "settings" | "plus">(null);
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

/** Which execution flow the recent thread is inside — used to keep short follow-ups ("1", "0x…") in the right lane. */
function threadFlowContext(thread: Msg[]): "automation" | "transfer" | null {
  for (let i = thread.length - 1; i >= 0 && i >= thread.length - 5; i--) {
    const m = thread[i]!;
    if (m.role === "assistant") {
      if (m.data.intent === "AUTOMATION_CONFIRM") return "automation";
      if (m.data.intent === "DIRECT_TRANSFER" || m.data.intent === "CROSS_CHAIN_BRIDGE") return "transfer";
      if (typeof m.data.reply === "string" && /autonomous rule|automation rule|Automation Policy/i.test(m.data.reply)) return "automation";
    }
    if (m.role === "user") {
      if (automationPromptIntent(m.draft.text)) return "automation";
      if (transferPromptMode(m.draft.text)) return "transfer";
    }
  }
  return null;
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
  // Ask only what's missing: detect exactly which inputs are absent or ambiguous.
  const missAmount = pf.missing.includes("amount") || pf.ambiguous.some((a) => a.startsWith("amount"));
  const missRecipient = pf.missing.includes("recipient address") || pf.ambiguous.some((a) => a.startsWith("recipient")) || pf.checks.some((c) => c.id === "recipient" && c.status === "fail");
  const missSrc = pf.missing.includes("source chain") || pf.ambiguous.some((a) => a.startsWith("source"));
  const missDst = pf.missing.includes("destination chain") || pf.ambiguous.some((a) => a.startsWith("destination") || a.startsWith("source and destination"));
  const nothingDetected = !missAmount && !missRecipient && !missSrc && !missDst;
  const showAmount = missAmount || nothingDetected || !amount.trim();
  const showRecipient = missRecipient || nothingDetected;
  const needs = [
    ...(missAmount ? ["the amount"] : []),
    ...(missRecipient ? ["the recipient"] : []),
    ...(missSrc ? ["the source chain"] : []),
    ...(missDst ? ["the destination chain"] : []),
  ];
  const askLine = needs.length
    ? `I just need ${needs.join(" and ")} — nothing is locked or sent yet.`
    : "Correct the details below — nothing is locked or sent yet.";
  const canContinue = !!src && (mode !== "CROSS_CHAIN_BRIDGE" || !!dst) && !!amount.trim() && (mode !== "DIRECT_TRANSFER" || !!recipient.trim());
  const board = (
    <ul className="pf-list mt-2">
      {pf.checks.map((c) => (
        <li key={c.id} className={`pf-row is-${c.status}`}>
          <span className="pf-mark" aria-hidden="true">{MARK[c.status]}</span>
          <span className="min-w-0"><span className="text-ink-2">{c.label}</span><span className="pf-detail">{c.detail}</span></span>
        </li>
      ))}
    </ul>
  );
  return (
    <div className="mt-3 border-t border-line pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[13px] font-semibold text-ink">{fieldIssue && lockedTask === undefined ? "A few details needed" : "Pre-Flight Rules Board"}</span>
        <span className={`text-[11.5px] font-medium ${pf.ok ? "text-pos" : "text-neg"}`}>{status}</span>
        <span className="text-[11px] text-muted-2">checked {new Date(pf.checkedAt).toLocaleTimeString()}</span>
      </div>
      {lockedTask === undefined && fieldIssue ? (
        <>
          <div className="mt-2 text-[13px] text-ink-2">{askLine}</div>
          <div className="mt-2.5 space-y-2.5">
            {missSrc && (
              <div>
                <div className="text-[11px] text-muted-2">{mode === "DIRECT_TRANSFER" ? "Network" : "From"}</div>
                <div className="mt-1 flex flex-wrap gap-1.5">{CCTP_CHAINS.map((c) => <button key={c.id} type="button" className={`pill ${src === c.id ? "pill-on" : ""}`} onClick={() => { setSrc(c.id); if (mode === "DIRECT_TRANSFER") setDst(c.id); }}>{c.label}</button>)}</div>
              </div>
            )}
            {missDst && mode === "CROSS_CHAIN_BRIDGE" && (
              <div>
                <div className="text-[11px] text-muted-2">To</div>
                <div className="mt-1 flex flex-wrap gap-1.5">{CCTP_CHAINS.map((c) => <button key={c.id} type="button" className={`pill ${dst === c.id ? "pill-on" : ""}`} onClick={() => setDst(c.id)}>{c.label}</button>)}</div>
              </div>
            )}
            {showAmount && (
              <div>
                <div className="text-[11px] text-muted-2">Amount (USDC)</div>
                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                  <input className="field !w-[110px] !text-xs" inputMode="decimal" placeholder="1" value={amount} onChange={(e) => setAmount(e.target.value)} />
                  {["0.5", "1", "5"].map((v) => <button key={v} type="button" className={`pill ${amount === v ? "pill-on" : ""}`} onClick={() => setAmount(v)}>{v} USDC</button>)}
                </div>
              </div>
            )}
            {showRecipient && (
              <div>
                <div className="text-[11px] text-muted-2">Recipient (full 0x address or ENS{mode === "CROSS_CHAIN_BRIDGE" ? " · blank = your SnowMoon wallet" : ""})</div>
                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                  <input className="field mono !min-w-[220px] !flex-1 !text-xs" placeholder={mode === "CROSS_CHAIN_BRIDGE" ? "0x… or leave blank for self-bridge" : "0x…"} value={recipient} onChange={(e) => setRecipient(e.target.value)} />
                  <button type="button" className={`pill ${recipient && pf.wallet && recipient.toLowerCase() === pf.wallet.toLowerCase() ? "pill-on" : ""}`} onClick={() => setRecipient(pf.wallet ?? "")}>Self Wallet</button>
                </div>
              </div>
            )}
          </div>
          <button className="btn btn-sm btn-snow mt-3" disabled={busy || !canContinue} onClick={() => onRecheck(fields)}>Continue</button>
          <details className="pf-more">
            <summary><Icon name="chevron" size={12} /> Pre-flight details</summary>
            {board}
          </details>
        </>
      ) : board}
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

const short0x = (value?: string) => value && /^0x[0-9a-fA-F]{40}$/.test(value) ? `${value.slice(0, 6)}…${value.slice(-4)}` : value || "—";

function automationTriggerText(plan: AutomationPlan): string {
  const chain = plan.sourceChain === "unichain-sepolia" ? "Unichain Sepolia" : "Base Sepolia";
  return plan.triggerType === "BALANCE_ABOVE"
    ? `${chain} USDC balance passes ${plan.thresholdAmount} USDC`
    : `single incoming ${chain} deposit ≥ ${plan.thresholdAmount} USDC`;
}

function automationAmountText(plan: AutomationPlan): string {
  return plan.amountMode === "FIXED_AMOUNT" ? `${plan.fixedAmount ?? "?"} USDC`
    : plan.amountMode === "FULL_BALANCE" ? "Full balance"
    : plan.amountMode === "DEPOSIT_AMOUNT" ? "Exact incoming deposit"
    : "Excess above threshold";
}

function automationRecipientsText(plan: AutomationPlan): string {
  if (!plan.splits?.length) return short0x(plan.recipientInput);
  const srcLabel = plan.sourceChain === "unichain-sepolia" ? "Unichain" : "Base";
  return plan.splits.map((leg) => {
    const action = leg.action === "RETAIN" ? `keep on ${srcLabel}` : leg.action === "DIRECT_TRANSFER" ? "direct send" : "bridge";
    return `${leg.percent}% ${action}${leg.action === "RETAIN" ? "" : ` → ${short0x(leg.recipientInput)}`}`;
  }).join(" · ");
}

const planChainLabel = (id?: string) => id === "unichain-sepolia" ? "Unichain Sepolia" : "Base Sepolia";

function AutomationConfirmCard({ plan, busy, onArm }: { plan: AutomationPlan; busy: boolean; onArm: () => Promise<boolean> }) {
  const [pending, setPending] = useState(false);
  const [armed, setArmed] = useState(false);
  const arm = async () => {
    if (pending || armed) return;
    setPending(true);
    try { if (await onArm()) setArmed(true); }
    finally { setPending(false); }
  };
  return (
    <div className="mt-3 border-t border-line pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[13px] font-semibold text-ink">Automation Policy</span>
        <span className="text-[11.5px] text-muted-2">not armed yet</span>
      </div>
      <div className="mt-2 grid gap-1.5 text-[12px] text-muted">
        <div><span className="text-muted-2">Trigger · </span><span className="text-ink-2">{automationTriggerText(plan)}</span></div>
        {plan.senderFilter && (
          <div><span className="text-muted-2">From · </span><span className="text-ink-2 font-mono">{plan.senderFilter.includes(".") ? plan.senderFilter : short0x(plan.senderFilter)}</span><span className="text-muted-2"> only — deposits from any other sender are ignored</span></div>
        )}
        <div><span className="text-muted-2">Amount · </span><span className="inline-flex items-center gap-1.5 text-ink-2"><UsdcLogo size={13} />{automationAmountText(plan)}</span></div>
        <div><span className="text-muted-2">ENS/Recipients · </span><span className="text-ink-2 break-words">{automationRecipientsText(plan)}</span></div>
        <div><span className="text-muted-2">Max Single Tx Cap · </span><span className="text-ink-2">{plan.maxSingleTxCap} USDC</span></div>
        <div><span className="text-muted-2">Cooldown · </span><span className="text-ink-2">{plan.cooldownSeconds}s</span><span className="text-muted-2"> · Watchdog Escrow · </span><span className="text-ink-2">0.01 USDC only when triggered</span></div>
      </div>
      {plan.splits?.length ? (
        <div className="mt-2 space-y-1 border-l border-line pl-3">
          {plan.splits.map((leg, index) => (
            <div key={`${leg.percent}-${index}`} className="text-[11.5px] text-muted">
              <span className="font-medium text-ink-2">Leg {index + 1}</span> · {leg.percent}% · {leg.action === "RETAIN" ? `retain in SnowMoon wallet on ${planChainLabel(plan.sourceChain)}` : `${leg.action === "BRIDGE_AND_SEND" ? `bridge to ${planChainLabel(leg.dst ?? (plan.sourceChain === "base-sepolia" ? "unichain-sepolia" : "base-sepolia"))}` : "same-chain transfer"} → ${short0x(leg.recipientInput)}`}
            </div>
          ))}
        </div>
      ) : null}
      <button className="btn btn-sm btn-snow mt-3" disabled={busy || pending || armed} onClick={() => void arm()}>
        {armed ? "Rule armed" : pending ? "Arming rule…" : "Confirm & Arm Rule"}
      </button>
      <p className="mt-1.5 text-[11px] text-muted-2">The Lasna watcher subscribes on-chain after arming. Funds remain untouched until the trigger fires.</p>
    </div>
  );
}

function AssistantBubble({ m, onLock, onIntake, onCctpRecheck, onCctpLock, onArmAutomation, network, busy, lockedTask }: {
  onCctpRecheck: (draft: Draft, fields: CctpFields) => void;
  onCctpLock: (draft: Draft, fee: string, fields: CctpFields) => void;
  onArmAutomation: (draft: Draft, plan: AutomationPlan) => Promise<boolean>;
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
      {m.data.intent === "AUTOMATION_CONFIRM" && m.data.automation && (
        <AutomationConfirmCard plan={m.data.automation} busy={busy} onArm={() => onArmAutomation(m.draft, m.data.automation!)} />
      )}
      {detectArmedRule(m.data.reply) && (
        <AutomationTree
          ruleId={detectArmedRule(m.data.reply)!}
          onTerminal={(t) => emitRuleTerminal(detectArmedRule(m.data.reply)!, t)}
        />
      )}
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
  const [slashIdx, setSlashIdx] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState<string | null>(null);
  const [palettePos, setPalettePos] = useState<{ left: number; width: number; bottom: number } | null>(null);
  const [multiline, setMultiline] = useState(false);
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
  const [thinkingLabel, setThinkingLabel] = useState("Analyzing request…");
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
    try {
      const pending = window.sessionStorage.getItem("snowmoon:pending-prefill");
      if (pending) {
        window.sessionStorage.removeItem("snowmoon:pending-prefill");
        setText(pending);
        setTimeout(() => textarea.current?.focus(), 60);
      }
    } catch { /* private mode */ }
    return () => window.removeEventListener("snowmoon:prefill-prompt", onPrefill);
  }, []);
  const lastResizeText = useRef<string | null>(null);
  useEffect(() => {
    const el = textarea.current;
    if (!el) return;
    // Polling re-renders must never re-measure the textarea: only recompute when the
    // actual text content changed since the last measurement.
    if (lastResizeText.current === text) return;
    lastResizeText.current = text;
    if (!text) {
      // Empty state: geometry is fully owned by CSS (fixed single-line height) — clear any
      // previously set inline height so the layout can never drift between polling ticks.
      el.style.height = "";
      el.style.overflowY = "hidden";
      setMultiline(false);
      return;
    }
    el.style.height = "auto";
    const next = Math.min(el.scrollHeight, 160);
    el.style.height = `${next}px`;
    el.style.overflowY = el.scrollHeight > 160 ? "auto" : "hidden";
    setMultiline(el.scrollHeight > 46);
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
    const frag = slashFragment(v);
    if (frag !== null && slashDismissed !== frag) setSlashIdx(0);
    if (frag !== null && slashDismissed !== null && slashDismissed !== frag) setSlashDismissed(null);
  }

  const slashFrag = slashFragment(text);
  const slashOpen = slashFrag !== null && slashDismissed !== slashFrag;

  useLayoutEffect(() => {
    if (!slashOpen) { setPalettePos(null); return; }
    const update = () => {
      const el = pop.ref.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      setPalettePos({ left: r.left, width: r.width, bottom: window.innerHeight - r.top + 8 });
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => { window.removeEventListener("resize", update); window.removeEventListener("scroll", update, true); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slashOpen, slashFrag]);
  const slashFiltered = SLASH_COMMANDS.filter((c) => c.id.startsWith((slashFrag ?? "").toLowerCase()));

  function pickSlash(id: SlashId) {
    const cmd = SLASH_COMMANDS.find((c) => c.id === id)!;
    setText((t) => t.replace(/(?:^|\s)\/[a-z]*$/, (m) => `${m.startsWith(" ") ? " " : ""}${cmd.label} `));
    if (cmd.capability) { setCapability(cmd.capability as CapabilityId); setCapPicked(true); }
    setSlashDismissed(null);
    textarea.current?.focus();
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
      if (Number(t.status) <= 3) return { id: m.taskId, status: Number(t.status) };
    }
    return null;
  }, [thread, chainTasks]);
  const [ruleTerminal, setRuleTerminal] = useState<Record<string, boolean>>({});
  useEffect(() => {
    const fn = (rid: string, t: boolean) => setRuleTerminal((s) => (s[rid] === t ? s : { ...s, [rid]: t }));
    ruleTerminalListeners.add(fn);
    return () => { ruleTerminalListeners.delete(fn); };
  }, []);
  const [stopped, setStopped] = useState<Record<string, true>>({});
  const [stopping, setStopping] = useState(false);
  const chatAbort = useRef<AbortController | null>(null);
  const paused = useRef<{ draft: Draft; extra?: { target?: string; chain?: string; budget?: string; automationPreset?: string }; cctp?: CctpFields } | null>(null);
  const stopHandled = !!liveTask && (!!stopped[liveTask.id.toString()] || liveTask.status === 2);
  // The newest armed automation rule still live (watching or executing) — drives the stop button even before any task exists.
  const liveRule = useMemo(() => {
    for (let i = thread.length - 1; i >= 0; i--) {
      const m = thread[i]!;
      if (m.role !== "assistant" || !m.data?.reply) continue;
      const rid = detectArmedRule(m.data.reply);
      if (rid) return ruleTerminal[rid] ? null : rid;
    }
    return null;
  }, [thread, ruleTerminal]);
  // Stays true for the whole live run: from task/rule start until the execution trace fully resolves
  // (delivery + settlement + receipts). Even after a halt is handed to the Backup Agent the button
  // remains visible so the failover state is unambiguous — it is disabled rather than flipped back
  // to the send arrow, since the run is still finishing on-chain.
  const stopActive = !!liveRule || !!liveTask;

  async function stopLive() {
    if (thinking && chatAbort.current) { chatAbort.current.abort(); return; }
    if (!liveTask && liveRule && !stopping) {
      setStopping(true);
      try {
        const res = await fetch(`${profile.agentUrl}/kill-primary`, { method: "POST" });
        if (!res.ok) throw new Error(`agent responded ${res.status}`);
        showToast("Primary Agent halted — Reactive watchdog will fail over to the Backup Agent at the next missed heartbeat");
      } catch (e) {
        showToast(`Stop failed: ${errorMessage(e)}`);
      } finally {
        setStopping(false);
      }
      return;
    }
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

  async function runChat(d: Draft, extra?: { target?: string; chain?: string; budget?: string; automationPreset?: string }, cctp?: CctpFields) {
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
    // Accurate loading label by intent — never default to security audit unless one was explicitly requested.
    const flow = threadFlowContext(thread);
    const auditRequested = (d.picked && d.capability === "security-audit") || /\b(audit|vulnerabilit\w*|exploit|security scan|security review)\b/i.test(d.text);
    setThinkingLabel(
      automationPromptIntent(d.text) ? "Configuring autonomous rule & Reactive watcher…"
        : cctp || transferPromptMode(d.text) ? "Verifying route, balances & CCTP V2 quote…"
        : flow === "automation" ? "Configuring autonomous rule & Reactive watcher…"
        : flow === "transfer" ? "Verifying route, balances & CCTP V2 quote…"
        : auditRequested ? "Running smart-contract security audit…"
        : "Analyzing request…",
    );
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
    setThinkingLabel("Locking escrow & dispatching…");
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
    setThinkingLabel("Verifying route, balances & CCTP V2 quote…");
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

  async function armAutomation(draft: Draft, plan: AutomationPlan): Promise<boolean> {
    if (!address) { openConnectModal?.(); return false; }
    try {
      const res = await sessionPost(profile.agentUrl, "/automations", address, plan, signMessageAsync);
      const body = await res.json().catch(() => ({})) as { error?: string; rule?: { id: string; thresholdAmount: string; sourceChain: string; triggerType: string; amountMode: string; fixedAmount?: string; maxSingleTxCap: string; cooldownSeconds: number; mode: string; resolvedRecipient: string; ensName?: string; splitLegs?: { percent: number; action: string; recipient?: string; ensName?: string }[] } };
      if (!res.ok || !body.rule) throw new Error(body.error ?? `agent responded ${res.status}`);
      const r = body.rule;
      const srcLabel = r.sourceChain === "unichain-sepolia" ? "Unichain Sepolia" : "Base Sepolia";
      const amount = r.amountMode === "FIXED_AMOUNT" ? `**${r.fixedAmount} USDC**` : r.amountMode === "FULL_BALANCE" ? "the full balance" : r.amountMode === "DEPOSIT_AMOUNT" ? "the exact incoming deposit" : "the excess above the threshold";
      const recipientText = r.splitLegs?.length
        ? r.splitLegs.map((leg) => `${leg.percent}% ${leg.action === "RETAIN" ? "retained" : `→ ${leg.ensName ?? leg.recipient}`}`).join(" · ")
        : r.ensName ? `**${r.ensName}** (\`${r.resolvedRecipient}\`)` : `\`${r.resolvedRecipient}\``;
      const reply = `Rule **${r.id}** armed and watching on-chain.\n\n- Trigger: ${srcLabel} USDC ${r.triggerType === "BALANCE_ABOVE" ? `balance passes **${r.thresholdAmount}**` : `deposit of at least **${r.thresholdAmount}** lands`}\n- Action: route ${amount} to ${recipientText}\n- Max Single Tx Cap: **${r.maxSingleTxCap} USDC** · Cooldown: **${r.cooldownSeconds}s**\n- Watchdog Escrow: **0.01 USDC** locked only when the rule fires\n\n${r.mode === "ONE_TIME" ? "One-time" : "Recurring"} rule. The Reactive watcher subscription on Lasna is live, it fires autonomously with zero clicks, and it is now on your Automations board under **Live & Waiting**.`;
      push({ role: "assistant", data: { intent: "CONVERSATION", reply, router: { provider: "heuristic", model: "automation-confirm" } }, draft });
      onExecuted?.();
      return true;
    } catch (e) {
      showToast(`Rule arming failed: ${errorMessage(e)}`);
      return false;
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

  async function sendJudgePreset(preset: (typeof JUDGE_PRESETS)[number]) {
    if (busy) return;
    if (walletGate) { setText(preset.prompt); openWalletGate(); return; }
    if (liveTask) { showToast(`Task #${liveTask.id} is still running. Wait for it to finish or press Stop first.`); return; }
    const d: Draft = { text: preset.prompt, files: [], capability: "analysis", budget: "", picked: false };
    push({ role: "user", draft: d, mode: "chat" });
    setText("");
    if (preset.id === "failover") {
      try {
        const res = await fetch(`${profile.agentUrl}/demo/crash-after-burn`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: true }) });
        if (!res.ok) throw new Error(`agent responded ${res.status}`);
        showToast("Mid-bridge halt simulation armed — confirm the bridge pre-flight to start the failover drill");
      } catch (e) {
        showToast(`Failover drill setup failed: ${errorMessage(e)}`);
      }
    }
    await runChat(d, preset.id === "sweep" || preset.id === "split" ? { automationPreset: preset.id } : undefined);
  }

  async function submit() {
    if (busy) return;
    if (walletGate) { openWalletGate(); return; }
    let prompt = text.trim();
    const slashHit = /^\/(bridge|transfer|audit|security|automate|status)\s*/i.exec(prompt);
    if (slashHit) {
      const cmd = SLASH_COMMANDS.find((c) => c.id === slashHit[1]!.toLowerCase());
      if (cmd?.capability) setCapability(cmd.capability as CapabilityId);
      prompt = prompt.slice(slashHit[0].length).trim() || (slashHit[1]!.toLowerCase() === "status" ? "Show my wallet balances, watchdog health and recent task status" : slashHit[1]!.toLowerCase() === "automate" ? "I want to create an automation rule" : prompt.slice(slashHit[0].length).trim());
    }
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
    if (slashOpen && slashFiltered.length) {
      if (e.key === "ArrowDown") { e.preventDefault(); setSlashIdx((i) => (i + 1) % slashFiltered.length); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); setSlashIdx((i) => (i - 1 + slashFiltered.length) % slashFiltered.length); return; }
      if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); pickSlash(slashFiltered[Math.min(slashIdx, slashFiltered.length - 1)]!.id); return; }
      if (e.key === "Escape") { e.preventDefault(); setSlashDismissed(slashFrag); return; }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void submit(); }
  }

  function onDrop(e: DragEvent) {
    e.preventDefault();
    setDragging(false);
    if (e.dataTransfer.files.length) void addFiles(e.dataTransfer.files);
  }


  const empty = thread.length === 0;
  const userIntentBadge = (index: number, draft: Draft): string | null => {
    // Automation phrasing is the user's intent — it wins even over the response, so a preset
    // can never be mislabeled as a bridge while the agent routes it.
    if (automationPromptIntent(draft.text)) return "Automation Rule";
    const response = thread.slice(index + 1).find((item) => item.role === "assistant");
    if (response?.role === "assistant") {
      if (response.data.intent === "AUTOMATION_CONFIRM") return "Automation Rule";
      if (response.data.intent === "DIRECT_TRANSFER") return "Direct Transfer";
      if (response.data.intent === "CROSS_CHAIN_BRIDGE") return "Cross-Chain Bridge";
    }
    const mode = transferPromptMode(draft.text);
    return mode === "DIRECT_TRANSFER" ? "Direct Transfer" : mode === "CROSS_CHAIN_BRIDGE" ? "Cross-Chain Bridge" : null;
  };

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
                  {userIntentBadge(index, m.draft)
                    ? <span className="badge">{userIntentBadge(index, m.draft)}</span>
                    : m.draft.picked && <span className="badge">{capabilityById(m.draft.capability).label}</span>}
                  {m.draft.picked && m.draft.budget && <span className="badge">{m.draft.budget} USDC</span>}
                </div>
                {m.draft.text && <div className={`bubble-text whitespace-pre-wrap break-words ${/[{};]\s*$/m.test(m.draft.text) && m.draft.text.includes("\n") ? "is-code" : ""}`}>{m.draft.text}</div>}
                {m.draft.files.length > 0 && (
                  <div className="mt-1.5 flex flex-wrap justify-end gap-1.5">{m.draft.files.map((f) => <span key={f.name} className="badge mono !font-normal"><Icon name="clip" size={11} /> {f.name}</span>)}</div>
                )}
              </div>
            ) : m.role === "assistant" ? (
              <AssistantBubble key={m.id} m={m} lockedTask={lockedTaskFor(thread, m.id)} busy={busy} network={profile.id} onLock={(d) => void lockTask(d)} onIntake={(d, p) => void intakeContinue(d, p)} onCctpRecheck={(d, f) => void runChat(d, undefined, f)} onCctpLock={(d, fee, f) => void lockCctp(d, fee, f, `card-${chatId}-${m.id}`)} onArmAutomation={(d, plan) => armAutomation(d, plan)} />
            ) : m.role === "task" ? (
              <ChatTask key={m.id} taskId={BigInt(m.taskId)} lockHash={m.hash} capability={m.draft.capability} budget={m.draft.budget} isLast={!thread.slice(thread.indexOf(m) + 1).some((x) => x.role === "task")} onOpenTerminal={onOpenTask} onNewTask={onNewTask} />
            ) : (
              <div key={m.id} className="ai-card !border-[color:var(--neg-border)] text-[13px] text-neg">{m.text}</div>
            ),
          )}
          {(thinking || tx.pending) && (
            <div className="ai-card flex items-center gap-2.5 text-[13px] text-muted">
              <span className="typing"><i /><i /><i /></span>
              {tx.pending ?? thinkingLabel}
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
            className={`composer ${dragging ? "dragging" : ""} ${multiline ? "multiline" : ""}`}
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
            {slashOpen && slashFiltered.length > 0 && palettePos && createPortal(
              <div
                className="slash-palette"
                role="listbox"
                aria-label="Slash commands"
                style={{ position: "fixed", left: palettePos.left, width: palettePos.width, bottom: palettePos.bottom, zIndex: 55 }}
              >
                {slashFiltered.map((c, i) => (
                  <button
                    key={c.id}
                    role="option"
                    aria-selected={i === slashIdx}
                    className={`slash-item ${i === slashIdx ? "active" : ""}`}
                    onMouseEnter={() => setSlashIdx(i)}
                    onMouseDown={(e) => { e.preventDefault(); pickSlash(c.id); }}
                  >
                    <span className="slash-label mono">{c.label}</span>
                    <span className="slash-desc">{c.desc}</span>
                  </button>
                ))}
              </div>,
              document.body,
            )}

            {notice && <div className="mt-1 text-[11px] text-neg" role="alert">{notice}</div>}
            <div className="composer-bar">
              <input ref={fileInput} type="file" multiple accept={ACCEPT} className="hidden" onChange={(e) => { if (e.target.files) void addFiles(e.target.files); e.target.value = ""; }} />
              <div className="relative">
                <button className="icon-btn" title="Quick prompts & attachments" aria-label="Quick prompts and attachments" aria-expanded={pop.open === "plus"} onClick={() => pop.setOpen(pop.open === "plus" ? null : "plus")}><Icon name="plus" size={18} /></button>
                {pop.open === "plus" && (
                  <div className={`popover ${empty ? "popover-down" : ""} !min-w-[290px] p-2`} role="menu">
                    <div className="px-2.5 pb-1 pt-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-2">Try a prompt</div>
                    {[
                      "Bridge 0.15 USDC from Base Sepolia to 0xzax.eth on Unichain",
                      "Send 0.0005 ETH to 0x9f3b42Db25b116FB1c3E1E33c4A94dAE7683FfF9",
                      "Audit the SnowVault sample contract",
                      "When my balance passes 50 USDC, bridge the excess to Unichain",
                    ].map((q) => (
                      <button key={q} role="menuitem" className="menu-item" onClick={() => { setText(q); pop.setOpen(null); textarea.current?.focus(); }}>
                        <Icon name="chevron" size={13} /> <span className="text-left">{q}</span>
                      </button>
                    ))}
                    <div className="mt-1 border-t border-line px-2.5 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wide text-muted-2">Commands</div>
                    {SLASH_COMMANDS.map((c) => (
                      <button
                        key={c.id}
                        role="menuitem"
                        className="menu-item"
                        onClick={() => {
                          setText((t) => {
                            const stripped = t.replace(/^\/(bridge|transfer|audit|security|automate|status)\s*/i, "");
                            return `${c.label} ${stripped}`.trimEnd() + (stripped ? "" : " ");
                          });
                          if (c.capability) { setCapability(c.capability as CapabilityId); setCapPicked(true); }
                          pop.setOpen(null);
                          textarea.current?.focus();
                        }}
                      >
                        <span className="mono text-[12px] font-semibold">{c.label}</span>
                        <span className="text-muted-2 text-[11px] truncate">{c.desc}</span>
                      </button>
                    ))}
                    <div className="mt-1 border-t border-line px-2.5 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wide text-muted-2">Attach</div>
                    <button role="menuitem" className="menu-item" onClick={() => { pop.setOpen(null); fileInput.current?.click(); }}>
                      <Icon name="clip" size={14} /> <span>Attach .sol .rs .ts .js .py .md files</span>
                    </button>
                    <div className="px-2.5 py-1.5 text-[11px] text-muted-2">or type <span className="mono">/</span> for commands</div>
                  </div>
                )}
              </div>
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
                      : empty ? "Ask SnowMoon to bridge, automate, or audit, or type / for commands..." : "Reply or refine…"
                }
                aria-label="Task prompt"
              />
              <div className="ml-auto flex items-center gap-1.5">
                {(thinking || stopActive) ? (
                  <button
                    className="send-btn stop-btn"
                    disabled={stopping || (!thinking && stopHandled)}
                    onClick={() => void stopLive()}
                    aria-label="Stop"
                    title={thinking ? "Stop — pause before anything is locked" : !liveTask
                      ? "Stop the automation — halts the Primary Agent. Reactive detects the missed heartbeat and the Backup Agent finishes any in-flight task from the saved checkpoint"
                      : stopHandled
                        ? (liveTask.status === 2 ? `Task #${liveTask.id} was handed to the Backup Agent by Reactive; it finishes from the saved checkpoint` : `Primary Agent stopped on task #${liveTask.id}. Reactive is detecting the missed heartbeat and will fail over to the Backup Agent`)
                        : `Stop task #${liveTask.id}: halts the Primary Agent. Reactive detects the missed heartbeat and the Backup Agent finishes from the saved checkpoint`}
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
          <div className="preset-marquee" aria-label="One-click judge presets">
            <div className="preset-marquee-track">
              {[0, 1].map((copy) => (
                <div key={copy} className="preset-marquee-group" aria-hidden={copy === 1 ? true : undefined}>
                  {JUDGE_PRESETS.map((preset) => (
                    <button key={preset.id} type="button" className="suggest-chip" tabIndex={copy === 1 ? -1 : 0} onClick={() => void sendJudgePreset(preset)}>
                      {preset.id === "failover" ? <Icon name="pulse" size={13} /> : <UsdcLogo size={13} />}
                      {preset.label}
                    </button>
                  ))}
                </div>
              ))}
            </div>
          </div>
        )}

        {empty && (
          <div className="connect-ai-row">
            <span className="connect-ai-label">Connect with your AI</span>
            {([
              { id: "gemini", label: "Gemini", Logo: GeminiIcon },
              { id: "claude", label: "Claude", Logo: ClaudeIcon },
              { id: "chatgpt", label: "ChatGPT", Logo: OpenAiIcon },
              { id: "cursor", label: "Cursor", Logo: CursorIcon },
            ]).map((c) => (
              <button
                key={c.id}
                className="connect-ai-chip"
                title={`Connect SnowMoon to ${c.label} — execute real transfers, bridges and audits from ${c.label}`}
                onClick={() => window.dispatchEvent(new CustomEvent("snowmoon:open-mcp", { detail: { client: c.id } }))}
              >
                <c.Logo size={15} /> {c.label}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
