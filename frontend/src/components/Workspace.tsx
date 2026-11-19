"use client";

import { useConnectModal } from "@rainbow-me/rainbowkit";
import { useEffect, useRef, useState, type DragEvent, type KeyboardEvent } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { isAddress, parseEventLogs, parseUnits, zeroAddress, type Address } from "viem";
import { useAccount, usePublicClient } from "wagmi";
import { escrowAbi, usdcAbi } from "@/lib/abi";
import {
  CAPABILITIES,
  MAX_SPEC_CHARS,
  capabilityById,
  encodeSpec,
  type AttachedFile,
  type CapabilityId,
} from "@/lib/capabilities";
import {
  AGENT_URL,
  BACKUP_AGENT,
  BASESCAN,
  BASE_SEPOLIA_ID,
  ESCROW_ADDRESS,
  PRIMARY_AGENT,
  SAMPLE_CONTRACT,
  TIERS,
  TIMER_PRESETS,
  USDC_ADDRESS,
  USDC_DECIMALS,
  tierIndexForBudget,
  type TimerPreset,
} from "@/lib/config";
import { errorMessage, formatUsdc } from "@/lib/format";
import { useAgentStatus, useTasks, useTx, useUsdc } from "@/lib/hooks";
import { STATE } from "./AuditsLedger";
import { Icon } from "./Icons";

type Mode = "chat" | "task";

interface Preflight {
  engine: "near-ai" | "heuristic";
  model: string | null;
  capability: CapabilityId;
  capabilityLabel: string;
  tier: string;
  tierModel: string;
  verdict: "ready" | "needs_input" | "mismatch";
  suggestedCapability: CapabilityId | null;
  detected: string;
  summary: string;
  plan: string[];
  missing: string[];
  reply: string;
  sources: { name: string; lines: number; origin: string }[];
  notes: string[];
  latencyMs: number;
}

interface Draft { text: string; files: AttachedFile[]; capability: CapabilityId; budget: string }

type Msg =
  | { id: number; role: "user"; draft: Draft; mode: Mode }
  | { id: number; role: "preflight"; data: Preflight; draft: Draft }
  | { id: number; role: "task"; taskId: bigint; hash: string; draft: Draft }
  | { id: number; role: "error"; text: string };

type NewMsg = Msg extends infer M ? (M extends Msg ? Omit<M, "id"> : never) : never;

const BUDGETS = [
  { v: "2", label: "2 USDC · Fast" },
  { v: "10", label: "10 USDC · Standard" },
  { v: "15", label: "15 USDC · Deep" },
] as const;

const ACCEPT = ".sol,.rs,.ts,.tsx,.js,.jsx,.py,.md,.txt,.json";
const MAX_FILE_BYTES = 200_000;
const MAX_FILES = 4;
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

function VerdictBadge({ p }: { p: Preflight }) {
  if (p.verdict === "ready") return <span className="badge badge-pos">Ready for Task</span>;
  if (p.verdict === "mismatch") return <span className="badge badge-amber">Better as {p.suggestedCapability ? capabilityById(p.suggestedCapability).label : "another capability"}</span>;
  return <span className="badge badge-amber">Needs more input</span>;
}

function TaskBubble({ m, onOpen }: { m: Extract<Msg, { role: "task" }>; onOpen: (id: bigint) => void }) {
  const { data } = useTasks();
  const task = data?.tasks.find((t) => t.id === m.taskId);
  const cap = capabilityById(m.draft.capability);
  return (
    <div className="ai-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-[13.5px] font-semibold text-ink">Task #{m.taskId.toString()} locked in escrow</span>
          <span className="badge">{cap.label}</span>
          {task && <span className={`badge ${task.status >= 4 ? "badge-pos" : task.status === 3 ? "badge-amber" : "badge-accent"}`}>{task.status <= 2 && <span className="dot dot-live" />}{STATE[task.status]}</span>}
        </div>
        <button className="btn btn-sm" onClick={() => onOpen(m.taskId)}><Icon name="terminal" size={14} /> Open live terminal</button>
      </div>
      <p className="mt-2 text-xs text-muted">
        {m.draft.budget} USDC locked on Base Sepolia (<a className="mono underline decoration-line-2 underline-offset-2" href={`${BASESCAN}/tx/${m.hash}`} target="_blank" rel="noreferrer">{m.hash.slice(0, 10)}…</a>) and dispatched to the Primary worker. Reactive Lasna watches its heartbeats and fails over to the Backup if it goes silent.
      </p>
    </div>
  );
}

function PreflightBubble({ m, onRun, onSwitch, busy }: { m: Extract<Msg, { role: "preflight" }>; onRun: (d: Draft) => void; onSwitch: (c: CapabilityId) => void; busy: boolean }) {
  const p = m.data;
  return (
    <div className="ai-card">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <span className="ai-avatar"><Icon name="moon" size={13} /></span>
        <span className="text-[13px] font-semibold text-ink">Preflight · {p.capabilityLabel}</span>
        <VerdictBadge p={p} />
      </div>
      <div className="report !text-[13.5px]"><ReactMarkdown remarkPlugins={[remarkGfm]}>{p.reply}</ReactMarkdown></div>
      {p.plan.length > 0 && (
        <div className="mt-3">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-muted-2">Execution plan</div>
          <ol className="mt-1.5 list-decimal space-y-1 pl-5 text-[13px] text-ink-2">{p.plan.map((s, i) => <li key={i}>{s}</li>)}</ol>
        </div>
      )}
      {p.missing.length > 0 && (
        <ul className="mt-3 space-y-1 text-[13px] text-[color:var(--amber)]">{p.missing.map((s, i) => <li key={i}>• {s}</li>)}</ul>
      )}
      {(p.sources.length > 0 || p.notes.length > 0) && (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {p.sources.map((s) => <span key={s.name} className="badge mono !font-normal">{s.name.split("/").slice(-2).join("/")} · {s.lines} lines</span>)}
          {p.notes.filter((n) => /^Could not|unavailable/.test(n)).map((n) => <span key={n} className="badge badge-amber !font-normal">{n.slice(0, 90)}</span>)}
        </div>
      )}
      <div className="mt-3.5 flex flex-wrap items-center gap-2">
        {p.verdict === "mismatch" && p.suggestedCapability && (
          <button className="btn btn-sm" onClick={() => onSwitch(p.suggestedCapability!)}>Switch to {capabilityById(p.suggestedCapability).label}</button>
        )}
        <button className="btn btn-sm btn-snow" disabled={busy} onClick={() => onRun(m.draft)}>
          Run as Task · lock {m.draft.budget} USDC
        </button>
        <span className="text-[11px] text-muted-2">
          {p.engine === "near-ai" ? `NEAR AI ${p.model}` : "Heuristic check"} · {(p.latencyMs / 1000).toFixed(1)}s · {p.detected} · executes on {p.tierModel}
        </span>
      </div>
    </div>
  );
}

export function Workspace({ onTaskCreated, onOpenTask }: { onTaskCreated: (id: bigint) => void; onOpenTask: (id: bigint) => void }) {
  const { isConnected, chainId } = useAccount();
  const { openConnectModal } = useConnectModal();
  const client = usePublicClient({ chainId: BASE_SEPOLIA_ID });
  const { data: usdc } = useUsdc();
  const { data: agent } = useAgentStatus();
  const tx = useTx();
  const pop = usePopover();

  const [mode, setMode] = useState<Mode>("chat");
  const [text, setText] = useState("");
  const [files, setFiles] = useState<AttachedFile[]>([]);
  const [capability, setCapability] = useState<CapabilityId>("security-audit");
  const [capFilter, setCapFilter] = useState("");
  const [budget, setBudget] = useState("2");
  const [preset, setPreset] = useState<TimerPreset>("fast");
  const [primaryInput, setPrimaryInput] = useState<string | null>(null);
  const [backupInput, setBackupInput] = useState<string | null>(null);
  const [thread, setThread] = useState<Msg[]>([]);
  const [thinking, setThinking] = useState(false);
  const [notice, setNotice] = useState("");
  const [dragging, setDragging] = useState(false);
  const [shuffle, setShuffle] = useState(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const bottom = useRef<HTMLDivElement>(null);

  const cap = capabilityById(capability);
  const primary = primaryInput ?? PRIMARY_AGENT ?? agent?.agents?.primary ?? "";
  const backup = backupInput ?? BACKUP_AGENT ?? agent?.agents?.backup ?? "";
  const budgetNum = Number(budget);
  const validBudget = Number.isFinite(budgetNum) && budgetNum > 0 && /^\d+(\.\d{1,6})?$/.test(budget);
  const tier = TIERS[tierIndexForBudget(validBudget ? budgetNum : 0)];
  const busy = thinking || !!tx.pending;

  useEffect(() => { bottom.current?.scrollIntoView({ behavior: "smooth", block: "end" }); }, [thread.length, thinking]);
  useEffect(() => {
    const el = textarea.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 260)}px`;
  }, [text]);

  const push = (m: NewMsg) => setThread((t) => [...t, { ...m, id: nextId++ } as Msg]);

  async function addFiles(list: FileList | File[]) {
    setNotice("");
    const incoming = [...list];
    const next: AttachedFile[] = [];
    for (const f of incoming) {
      if (files.length + next.length >= MAX_FILES) { setNotice(`Up to ${MAX_FILES} files per task.`); break; }
      if (f.size > MAX_FILE_BYTES) { setNotice(`${f.name} is over 200 KB. Link it on GitHub instead; the worker fetches it.`); continue; }
      next.push({ name: f.name, content: await f.text(), size: f.size });
    }
    setFiles((cur) => [...cur, ...next.filter((n) => !cur.some((c) => c.name === n.name))]);
  }

  function onTextChange(v: string) {
    setText(v);
    const at = /(^|\s)@([\w-]*)$/.exec(v);
    if (at) { setCapFilter(at[2] ?? ""); pop.setOpen("cap"); }
    else if (pop.open === "cap" && capFilter) { setCapFilter(""); pop.setOpen(null); }
  }

  function pickCapability(id: CapabilityId) {
    setCapability(id);
    setText((t) => t.replace(/(^|\s)@[\w-]*$/, "$1"));
    setCapFilter("");
    pop.setOpen(null);
    textarea.current?.focus();
  }

  async function runPreflight(d: Draft) {
    setThinking(true);
    try {
      const history = thread.flatMap((m) =>
        m.role === "user" ? [{ role: "user", content: m.draft.text || m.draft.files.map((f) => f.name).join(", ") }] : m.role === "preflight" ? [{ role: "assistant", content: m.data.reply }] : [],
      );
      const res = await fetch(`${AGENT_URL}/preflight`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ capability: d.capability, input: encodeSpec(d.capability, d.text, d.files).replace(/^\[snowmoon:[^\]]+\]\s*/, ""), budgetUsdc: Number(d.budget), history }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error((body as { error?: string }).error ?? `agent responded ${res.status}`);
      push({ role: "preflight", data: body as Preflight, draft: d });
    } catch (e) {
      push({ role: "error", text: `Preflight failed: ${errorMessage(e)}` });
    } finally {
      setThinking(false);
    }
  }

  function taskProblem(d: Draft): string {
    const amount = Number(d.budget);
    const spec = encodeSpec(d.capability, d.text, d.files);
    if (!ESCROW_ADDRESS || !USDC_ADDRESS) return "Contract addresses are not configured.";
    if (!isConnected) return "connect";
    if (chainId !== BASE_SEPOLIA_ID) return "Switch your wallet to Base Sepolia first.";
    if (!isAddress(primary)) return "Primary worker address is invalid (Settings → Worker routing).";
    if (backup && !isAddress(backup)) return "Backup worker address is invalid.";
    if (backup && backup.toLowerCase() === primary.toLowerCase()) return "Primary and backup workers must differ.";
    if (!Number.isFinite(amount) || amount <= 0) return "Choose a USDC budget.";
    if (spec.length > MAX_SPEC_CHARS) return `This task is ${spec.length.toLocaleString()} characters; on-chain specs are capped at ${MAX_SPEC_CHARS.toLocaleString()}. Link large code on GitHub instead.`;
    if (usdc && usdc.balance < parseUnits(d.budget, USDC_DECIMALS)) return `Insufficient balance (${formatUsdc(usdc.balance)} USDC). Use “Mint 1,000 Test USDC” first.`;
    return "";
  }

  async function lockTask(d: Draft) {
    const problem = taskProblem(d);
    if (problem === "connect") { openConnectModal?.(); return; }
    if (problem) { push({ role: "error", text: problem }); return; }
    const amount = parseUnits(d.budget, USDC_DECIMALS);
    const timers = TIMER_PRESETS[preset];
    if (!usdc || usdc.allowance < amount) {
      const ok = await tx.send("Approving USDC…", { address: USDC_ADDRESS!, abi: usdcAbi, functionName: "approve", args: [ESCROW_ADDRESS!, amount] });
      if (!ok) { push({ role: "error", text: `Approval failed: ${tx.error || "rejected"}` }); return; }
    }
    const hash = await tx.send("Locking USDC in escrow…", {
      address: ESCROW_ADDRESS!,
      abi: escrowAbi,
      functionName: "createTask",
      args: [primary as Address, (backup || zeroAddress) as Address, amount, BigInt(timers.heartbeat), BigInt(timers.execution), BigInt(timers.review), encodeSpec(d.capability, d.text, d.files)],
    });
    if (!hash) { push({ role: "error", text: "The escrow transaction did not go through. Check your wallet and try again." }); return; }
    try {
      const receipt = await client!.getTransactionReceipt({ hash });
      const [ev] = parseEventLogs({ abi: escrowAbi, eventName: "TaskCreated", logs: receipt.logs });
      const id = ev?.args.taskId;
      if (id !== undefined) {
        push({ role: "task", taskId: id, hash, draft: d });
        onTaskCreated(id);
      }
    } catch (e) {
      push({ role: "error", text: `Task locked (${hash.slice(0, 10)}…) but its id could not be read: ${errorMessage(e)}` });
    }
  }

  async function submit() {
    if (busy) return;
    const d: Draft = { text: text.trim(), files, capability, budget: validBudget ? budget : "2" };
    if (!d.text && !d.files.length) return;
    if (mode === "task") {
      const problem = taskProblem(d);
      if (problem === "connect") { openConnectModal?.(); return; }
      if (problem) { setNotice(problem); return; }
    }
    setNotice("");
    push({ role: "user", draft: d, mode });
    setText("");
    setFiles([]);
    if (mode === "chat") await runPreflight(d);
    else await lockTask(d);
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
    const c = capabilityById(id);
    if (id === "security-audit") setText(SAMPLE_CONTRACT);
    else if (id === "data-extraction") setText(`${c.chip}:\n{"token":{"symbol":"USDC","decimals":6,"chainId":84532,"address":"${USDC_ADDRESS ?? "0x…"}"},"fees":{"protocol":"0%","gasToken":"ETH"}}`);
    else setText(c.chip);
    textarea.current?.focus();
  }

  const empty = thread.length === 0;
  const caps = CAPABILITIES.filter((c) => !capFilter || c.label.toLowerCase().includes(capFilter.toLowerCase()) || c.id.includes(capFilter.toLowerCase()));
  const sendLabel = mode === "chat" ? "Free NEAR AI preflight — no USDC spent" : `Locks ${validBudget ? budget : "—"} USDC in SnowMoonEscrow · ${tier.label} · ${tier.model}`;

  return (
    <div className={`canvas ${empty ? "is-empty" : "has-thread"}`}>
      {empty ? (
        <div className="canvas-hero">
          <span className="hero-icon" aria-hidden><Icon name="moon" size={22} /></span>
          <h1 className="hero-title">What should SnowMoon execute?</h1>
        </div>
      ) : (
        <div className="thread" role="log" aria-live="polite">
          {thread.map((m) =>
            m.role === "user" ? (
              <div key={m.id} className="bubble-user">
                <div className="mb-1 flex flex-wrap items-center justify-end gap-1.5">
                  <span className="badge">{capabilityById(m.draft.capability).label}</span>
                  <span className="badge">{m.mode === "chat" ? "Chat · preflight" : `Task · ${m.draft.budget} USDC`}</span>
                </div>
                {m.draft.text && <div className={`bubble-text whitespace-pre-wrap break-words ${/[{};]\s*$/m.test(m.draft.text) && m.draft.text.includes("\n") ? "is-code" : ""}`}>{m.draft.text}</div>}
                {m.draft.files.length > 0 && (
                  <div className="mt-1.5 flex flex-wrap justify-end gap-1.5">{m.draft.files.map((f) => <span key={f.name} className="badge mono !font-normal"><Icon name="clip" size={11} /> {f.name}</span>)}</div>
                )}
              </div>
            ) : m.role === "preflight" ? (
              <PreflightBubble key={m.id} m={m} busy={busy} onSwitch={(c) => setCapability(c)} onRun={(d) => { setMode("task"); void lockTask(d); }} />
            ) : m.role === "task" ? (
              <TaskBubble key={m.id} m={m} onOpen={onOpenTask} />
            ) : (
              <div key={m.id} className="ai-card !border-[color:var(--neg-border)] text-[13px] text-neg">{m.text}</div>
            ),
          )}
          {(thinking || tx.pending) && (
            <div className="ai-card flex items-center gap-2.5 text-[13px] text-muted">
              <span className="typing"><i /><i /><i /></span>
              {tx.pending ?? `NEAR AI is checking your ${cap.label.toLowerCase()} input…`}
            </div>
          )}
          <div ref={bottom} />
        </div>
      )}

      <div className="composer-wrap">
        <div className="composer-shell" ref={pop.ref}>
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
              onChange={(e) => onTextChange(e.target.value)}
              onKeyDown={onKey}
              placeholder={empty ? "Paste code, a GitHub link, or ask anything…" : "Reply or refine…"}
              aria-label="Task prompt"
            />
            <div className="composer-bar">
              <input ref={fileInput} type="file" multiple accept={ACCEPT} className="hidden" onChange={(e) => { if (e.target.files) void addFiles(e.target.files); e.target.value = ""; }} />
              <button className="icon-btn" title="Attach .sol .rs .ts .js .py .md files" aria-label="Attach files" onClick={() => fileInput.current?.click()}><Icon name="plus" size={18} /></button>
              <div className="seg" role="tablist" aria-label="Mode">
                <button role="tab" aria-selected={mode === "chat"} className={mode === "chat" ? "on" : ""} onClick={() => setMode("chat")} title="Free NEAR AI preflight — no USDC spent">
                  <Icon name="text" size={14} /> Chat
                </button>
                <button role="tab" aria-selected={mode === "task"} className={mode === "task" ? "on" : ""} onClick={() => setMode("task")} title="Lock USDC in escrow and dispatch to the workers">
                  <Icon name="shield" size={14} /> Task
                </button>
              </div>
              <div className="ml-auto flex items-center gap-1.5">
                <div className="relative">
                  <button className="ghost-btn" aria-haspopup="menu" aria-expanded={pop.open === "budget"} onClick={() => pop.setOpen(pop.open === "budget" ? null : "budget")} title={`${tier.label} · ${tier.model} · ${TIMER_PRESETS[preset].label}`}>
                    {validBudget ? budget : "—"} USDC · {tier.label.split(" ")[0]} <Icon name="chevron" size={12} />
                  </button>
                  {pop.open === "budget" && (
                    <div className={`popover popover-right ${empty ? "popover-down" : ""} !min-w-[270px] p-3`}>
                      <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-2">Budget → NEAR AI model</div>
                      {BUDGETS.map((b) => {
                        const t = TIERS[tierIndexForBudget(Number(b.v))];
                        return (
                          <button key={b.v} className={`menu-item ${budget === b.v ? "active" : ""}`} onClick={() => setBudget(b.v)}>
                            <span className="flex-1 text-left">{b.label}</span><span className="mono text-[11px] text-muted-2">{t.model}</span>
                          </button>
                        );
                      })}
                      <label className="mt-2 flex items-center gap-2 px-2.5 text-xs text-muted">
                        Custom
                        <input className="field num !w-24 !rounded-full !px-3 !py-1 !text-xs" inputMode="decimal" value={budget} onChange={(e) => setBudget(e.target.value.trim())} aria-label="Custom USDC budget" />
                        USDC
                      </label>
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
                <button className="send-btn" disabled={busy || (!text.trim() && !files.length)} onClick={() => void submit()} aria-label={mode === "chat" ? "Send for preflight" : "Lock USDC and start task"} title={sendLabel}>
                  <Icon name="send" size={17} />
                </button>
              </div>
            </div>
          </div>

          <div className="composer-tray">
            <div className="relative">
              <button className="tray-btn" aria-haspopup="menu" aria-expanded={pop.open === "cap"} onClick={() => { setCapFilter(""); pop.setOpen(pop.open === "cap" ? null : "cap"); }}>
                <Icon name={cap.icon} size={14} /> {cap.label}
              </button>
              {pop.open === "cap" && (
                <div className={`popover ${empty ? "popover-down" : ""}`} role="menu">
                  <div className="px-2.5 pb-1 pt-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-2">Capability{capFilter ? ` · @${capFilter}` : ""}</div>
                  {caps.map((c) => (
                    <button key={c.id} role="menuitemradio" aria-checked={c.id === capability} className={`menu-item ${c.id === capability ? "active" : ""}`} onClick={() => pickCapability(c.id)}>
                      <Icon name={c.icon} size={15} /> <span>{c.label}</span>
                    </button>
                  ))}
                  {!caps.length && <div className="px-2.5 py-2 text-xs text-muted">No capability matches “{capFilter}”.</div>}
                </div>
              )}
            </div>
            <div className="relative">
              <button className="tray-btn" aria-expanded={pop.open === "settings"} onClick={() => pop.setOpen(pop.open === "settings" ? null : "settings")}>
                <Icon name="gear" size={14} /> Worker routing
              </button>
              {pop.open === "settings" && (
                <div className={`popover ${empty ? "popover-down" : ""} !min-w-[320px] p-3`}>
                  <div className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-muted-2">Worker routing</div>
                  <label className="label" htmlFor="wr-primary">Primary worker</label>
                  <input id="wr-primary" className="field mono !text-xs" value={primary} onChange={(e) => setPrimaryInput(e.target.value.trim())} />
                  <label className="label mt-2.5" htmlFor="wr-backup">Backup worker</label>
                  <input id="wr-backup" className="field mono !text-xs" value={backup} placeholder="empty = refund on failure" onChange={(e) => setBackupInput(e.target.value.trim())} />
                  <p className="mt-2 text-[11px] text-muted-2">Defaults are the Railway Primary &amp; Backup wallets.</p>
                  {(primaryInput !== null || backupInput !== null) && (
                    <button className="btn btn-sm mt-2" onClick={() => { setPrimaryInput(null); setBackupInput(null); }}>Reset to defaults</button>
                  )}
                </div>
              )}
            </div>
            <span className="tray-hint">{mode === "chat" ? "Free preflight" : `Locks ${validBudget ? budget : "—"} USDC`}</span>
          </div>
        </div>

        {(notice || tx.error) && <p className="mt-2 text-center text-xs text-neg">{notice || tx.error}</p>}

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
