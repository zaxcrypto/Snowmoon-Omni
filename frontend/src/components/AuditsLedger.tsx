"use client";

import { Fragment, useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useAccount } from "wagmi";
import { useSignMessage } from "@/lib/walletChain";
import { escrowAbi, type Task } from "@/lib/abi";
import { capabilityById, describeSpec, cctpInstruction, parseTransferSpec } from "@/lib/capabilities";
import { formatUsdc, shortAddr } from "@/lib/format";
import { postCircleExec, useCctpCheckpoint, useChainNow, useCircleUserWallet, useProof, useReport, useReportPreview, useTasks, useTx, type AiRecovery, type Proof, type RefundStatus } from "@/lib/hooks";
import { useNetwork } from "@/lib/network-provider";
import { Countdown, ProofLedger, TxLink } from "./TaskBoard";
import type React from "react";

export const STATE = ["Working", "Working", "Failed Over", "Submitted", "Settled", "Auto-Released", "Refunded"] as const;
const STATE_BADGE = ["badge-accent", "badge-accent", "badge-amber", "badge-amber", "badge-pos", "badge-pos", "badge-neg"];

type DrawerMode = "report" | "proof";

export function ReportBody({ uri }: { uri: string }) {
  const { data, isLoading, error } = useReport(uri, true);
  if (!/^https?:\/\//.test(uri)) return <p className="mono break-all text-muted">{uri}</p>;
  if (isLoading) return <p className="text-xs text-muted">Loading report…</p>;
  if (error) return <p className="text-xs text-neg">Could not load the report: {(error as Error).message}</p>;
  if (!data) return null;
  if (data.refunded) return <p className="text-xs text-muted">Report access was disabled after the task refund.</p>;
  if (data.locked) return <LockedNotice uri={uri} />;
  return (
    <>
      {data.verified !== null && (
        <span className={`badge mb-3 ${data.verified ? "badge-pos" : "badge-neg"}`}>
          {data.verified ? "SHA-256 matches on-chain URI" : "SHA-256 mismatch: report differs from on-chain hash"}
        </span>
      )}
      {data.markdown.includes("## Reactive MCP Verification") && <div className="mb-3"><ReactiveMcpBadge issues={Number(/·\s*(\d+) issue\(s\) flagged/.exec(data.markdown)?.[1] ?? 0)} /></div>}
      <div className="report"><ReactMarkdown remarkPlugins={[remarkGfm]}>{data.markdown}</ReactMarkdown></div>
    </>
  );
}

export function ReactiveMcpBadge({ issues, checks }: { issues: number; checks?: number }) {
  return (
    <a className={`badge ${issues ? "badge-neg" : "badge-pos"}`} href="https://mcp.rnk.dev/mcp" target="_blank" rel="noreferrer" title="Official Reactive Network MCP diagnostics: check_rc_source + validate_subscription">
      Verified via Reactive MCP{checks ? ` · ${checks} check${checks === 1 ? "" : "s"}` : ""} · {issues ? `${issues} issue${issues === 1 ? "" : "s"} flagged` : "no issues"}
    </a>
  );
}

function LockedNotice({ uri }: { uri: string }) {
  const { data } = useTasks();
  const id = /\/reports\/(\d+)/.exec(uri)?.[1];
  const task = id ? data?.tasks.find((t) => t.id.toString() === id) : undefined;
  if (!task) return <p className="text-sm text-muted">The full report unlocks after the client settles the task on-chain.</p>;
  return <PreviewBody task={task} />;
}

function ProofBody({ task }: { task: Task }) {
  const { profile } = useNetwork();
  const { data: proof, isLoading } = useProof(task);
  const now = useChainNow();
  return (
    <>
      <div className="grid gap-2.5 sm:grid-cols-2">
        {[
          { k: "Client", v: shortAddr(task.client) },
          { k: "Budget", v: `${formatUsdc(task.budget)} USDC · ${(profile.tiers[task.tier] ?? profile.tiers[0]).label}` },
          { k: "Primary agent", v: shortAddr(task.primaryAgent) },
          { k: "Backup agent", v: /^0x0+$/.test(task.backupAgent) ? "none" : shortAddr(task.backupAgent) },
        ].map((r) => (
          <div key={r.k} className="flow px-3.5 py-2.5">
            <div className="text-[11px] uppercase tracking-wide text-muted-2">{r.k}</div>
            <div className="mono mt-0.5 text-ink-2">{r.v}</div>
          </div>
        ))}
      </div>
      <Countdown task={task} now={now} />
      <ProofLedger proof={proof} loading={isLoading} />
      {proof?.settledTx && (
        <div className="mt-2 text-xs text-muted">Settlement tx: <TxLink hash={proof.settledTx} base={profile.basescanUrl} /></div>
      )}
      <details className="mt-4">
        <summary className="cursor-pointer text-xs font-semibold text-muted">Target code</summary>
        <pre className="flow mono mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words px-4 py-3 text-ink-2">{task.targetCodeOrSpec}</pre>
      </details>
    </>
  );
}

export function Drawer({ task, mode, onClose }: { task: Task; mode: DrawerMode; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  // Portal to <body>: the cards' backdrop-filter would otherwise trap a fixed-position drawer inside them.
  return createPortal(
    <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-label={`Task #${task.id}`}>
      <button className="absolute inset-0 cursor-default bg-black/60 backdrop-blur-sm" aria-label="Close" onClick={onClose} />
      <aside className="drawer relative flex h-full w-full max-w-[720px] flex-col">
        <div className="flex items-center justify-between gap-3 border-b border-line px-6 py-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <h2 className="text-[15px] font-semibold text-ink">Task #{task.id.toString()}</h2>
            <span className={`badge ${STATE_BADGE[task.status]}`}>{STATE[task.status]}</span>
            <span className="text-xs text-muted">{mode === "report" ? `${capabilityById(describeSpec(task.targetCodeOrSpec).capability).label} deliverable` : "3-Tx cross-chain proof"}</span>
          </div>
          <button className="btn btn-sm" onClick={onClose}>Close</button>
        </div>
        <div className="flex-1 overflow-y-auto px-6 py-5">
          {mode === "report" ? (task.auditReportURI ? <ReportBody uri={task.auditReportURI} /> : <p className="text-sm text-muted">No report submitted yet.</p>) : <ProofBody task={task} />}
        </div>
      </aside>
    </div>,
    document.body,
  );
}

export type SheetMode = "preview" | "full" | "trace";

const LOCKED_FILLER = `function withdraw(uint256 amount) external nonReentrant {
    require(balances[msg.sender] >= amount, "insufficient balance");
    balances[msg.sender] -= amount;
    (bool ok, ) = msg.sender.call{value: amount}("");
    require(ok, "transfer failed");
    emit Withdrawn(msg.sender, amount);
}

modifier onlyOwner() {
    require(msg.sender == owner, "not owner");
    _;
}

function setOwner(address next) external onlyOwner {
    require(next != address(0), "zero owner");
    emit OwnerChanged(owner, next);
    owner = next;
}`;

/** Display label for a chain key like `base-sepolia` / `unichain-sepolia`. */
function chainLabel(key?: string): string {
  const k = (key ?? "").toLowerCase();
  if (k.includes("unichain")) return k.includes("sepolia") ? "Unichain Sepolia" : "Unichain";
  if (k.includes("base")) return k.includes("sepolia") ? "Base Sepolia" : "Base";
  if (k.includes("lasna") || k.includes("reactive")) return "Lasna";
  return key ? key[0]!.toUpperCase() + key.slice(1) : "—";
}

/** Short chain label for tight spaces (Route column): Base / Unichain / Lasna. */
function chainShort(key?: string): string {
  const k = (key ?? "").toLowerCase();
  if (k.includes("unichain")) return "Unichain";
  if (k.includes("lasna") || k.includes("reactive")) return "Lasna";
  if (k.includes("base")) return "Base";
  return key ?? "—";
}

/** One-click copy icon button with brief Copied feedback. */
function CopyBtn({ value, className }: { value: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      aria-label="Copy"
      title={copied ? "Copied" : "Copy"}
      className={`copybtn ${copied ? "is-copied" : ""} ${className ?? ""}`}
      onClick={(e) => {
        e.stopPropagation();
        navigator.clipboard.writeText(value).catch(() => undefined);
        setCopied(true);
        setTimeout(() => setCopied(false), 1400);
      }}
    >
      {copied
        ? <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 6.2 5 8.7l4.5-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
        : <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true"><rect x="4" y="4" width="6.5" height="6.5" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.3" /><path d="M8 4V2.7A1.2 1.2 0 0 0 6.8 1.5H2.7A1.2 1.2 0 0 0 1.5 2.7v4.1A1.2 1.2 0 0 0 2.7 8H4" fill="none" stroke="currentColor" strokeWidth="1.3" /></svg>}
    </button>
  );
}

/** Plain neat clickable hash link — no chip border or tinted background, just an honest link. */
function HashLink({ hash, base }: { hash?: string; base: string }) {
  if (!hash) return <span className="mono text-muted-2">—</span>;
  return (
    <a className="hashlink mono" href={`${base}/tx/${hash}`} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>
      {hash.slice(0, 6)}…{hash.slice(-4)}
      <svg width="9" height="9" viewBox="0 0 10 10" aria-hidden="true" className="hashlink-arrow"><path d="M2 8 8 2M3.5 1.5h5v5" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" /></svg>
    </a>
  );
}

/** Clickable explorer address link paired with a copy button. */
function AddrLink({ addr, base }: { addr: string; base: string }) {
  return (
    <span className="inline-flex items-center gap-1">
      <a className="hashlink mono" href={`${base}/address/${addr}`} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>
        {shortAddr(addr)}
        <svg width="9" height="9" viewBox="0 0 10 10" aria-hidden="true" className="hashlink-arrow"><path d="M2 8 8 2M3.5 1.5h5v5" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </a>
      <CopyBtn value={addr} />
    </span>
  );
}

/** Color-coded text pill for a chain — crisp typography instead of improvised brand shapes. */
function ChainPill({ chain }: { chain: string }) {
  const k = chain.toLowerCase();
  const label = k.includes("unichain") ? "Unichain" : k.includes("lasna") || k.includes("reactive") ? "Lasna" : "Base";
  const cls = k.includes("unichain") ? "cpill-unichain" : k.includes("lasna") || k.includes("reactive") ? "cpill-lasna" : "cpill-base";
  return <span className={`cpill ${cls}`}>{label}</span>;
}

const isSettled = (t: Task) => t.status === 4 || t.status === 5;
const reportHash = (uri: string) => /sha256=([0-9a-f]{64})/.exec(uri.split("#")[1] ?? "")?.[1];

/** One plain-text word per task state; no pills, no backgrounds. */
function ledgerState(task: Task, disputed: boolean): { label: string; color?: string } {
  if (task.status <= 2) return { label: "IN PROGRESS", color: "var(--muted)" };
  if (task.status === 3) return disputed ? { label: "REJECTED", color: "var(--neg)" } : { label: "DELIVERED" };
  if (task.status === 6) return { label: "REFUNDED", color: "var(--neg)" };
  return { label: task.status === 5 ? "AUTO-SETTLED" : "SETTLED", color: "var(--pos)" };
}

function StateText({ s }: { s: { label: string; color?: string } }) {
  return <span className="text-[11px] font-semibold tracking-[0.06em] text-ink" style={s.color ? { color: s.color } : undefined}>{s.label}</span>;
}

function Chevron({ open, onClick, label }: { open: boolean; onClick?: () => void; label?: string }) {
  return (
    <button type="button" className={`chev ${open ? "is-open" : ""}`} aria-label={label ?? (open ? "Collapse" : "Expand")} aria-expanded={open} onClick={onClick}>
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M3 4.5 6 7.5 9 4.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
    </button>
  );
}

export async function downloadReport(task: Task) {
  const res = await fetch(task.auditReportURI.split("#")[0]!, { cache: "no-store" });
  if (!res.ok) throw new Error(res.status === 403 ? "Report is locked until settlement" : `Report server responded ${res.status}`);
  const url = URL.createObjectURL(new Blob([await res.text()], { type: "text/markdown" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `snowmoon-task-${task.id}.md`;
  a.click();
  URL.revokeObjectURL(url);
}

function useSettle(task: Task) {
  const { profile } = useNetwork();
  const { address } = useAccount();
  const { data: circleUser } = useCircleUserWallet();
  const tx = useTx();
  const isClient = profile.id === "testnet"
    ? circleUser?.wallet?.address.toLowerCase() === task.client.toLowerCase()
    : !!address && address.toLowerCase() === task.client.toLowerCase();
  const settle = () => tx.send("approve", { address: profile.escrowAddress!, abi: escrowAbi, functionName: "approveWork", args: [task.id] });
  return { tx, isClient, settle };
}

function PreviewBody({ task, onSettle, onViewFull }: { task: Task; onSettle?: () => void; onViewFull?: () => void }) {
  const { data, isLoading, error } = useReportPreview(task.auditReportURI, true);
  if (isLoading) return <p className="text-xs text-muted">Loading verified preview…</p>;
  if (error) return <p className="text-xs text-neg">Could not load the preview: {(error as Error).message}</p>;
  if (!data) return <p className="text-sm text-muted">The agent no longer has this report on disk. The SHA-256 in the on-chain report URI remains the proof of delivery.</p>;
  const expected = reportHash(task.auditReportURI);
  const match = expected ? expected === data.sha256 : null;
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
        <span className="text-muted">{data.unlocked ? "Settled on-chain · full report unlocked" : "Verified preview · the full report unlocks on settlement"}</span>
        <span className="mono" style={match === false ? { color: "var(--neg)" } : undefined}>
          SHA-256 {data.sha256.slice(0, 10)}…{data.sha256.slice(-8)} · {match === null ? "no on-chain hash" : match ? "matches on-chain URI" : "does not match on-chain URI"}
        </span>
      </div>
      {data.reactiveMcp && <ReactiveMcpBadge issues={data.reactiveMcp.issues} checks={data.reactiveMcp.checks.length} />}
      <section>
        <div className="sheet-label">Executive summary</div>
        <div className="report"><ReactMarkdown remarkPlugins={[remarkGfm]}>{data.summary || "_This deliverable has no executive summary section._"}</ReactMarkdown></div>
      </section>
      <section className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        {(["critical", "high", "medium", "low"] as const).map((k) => (
          <div key={k} className="flow px-3.5 py-2.5">
            <div className="sheet-label !mb-0.5">{k}</div>
            <div className="num text-[20px] font-semibold text-ink" style={k === "critical" && data.severity[k] ? { color: "var(--neg)" } : undefined}>{data.severity[k]}</div>
          </div>
        ))}
      </section>
      {data.firstFinding && (
        <section>
          <div className="sheet-label">First finding</div>
          <div className="text-[13.5px] font-semibold text-ink">[{data.firstFinding.severity}] {data.firstFinding.title}</div>
          <div className="report"><ReactMarkdown remarkPlugins={[remarkGfm]}>{data.firstFinding.snippet}</ReactMarkdown></div>
        </section>
      )}
      {data.unlocked ? (
        onViewFull && <button className="btn" onClick={onViewFull}>View Full Audit</button>
      ) : (
        <section className="locked">
          <pre className="locked-body mono" aria-hidden="true">{LOCKED_FILLER}</pre>
          <div className="locked-cta">
            <div className="text-sm font-semibold text-ink">
              {data.findingCount > 1 ? `${data.findingCount - 1} more finding${data.findingCount === 2 ? "" : "s"}, r` : "R"}emediation code and {data.lockedSections.length} sections are locked
            </div>
            <div className="mt-1 max-w-[560px] text-xs text-muted">{data.lockedSections.slice(0, 6).join(" · ")}</div>
            {onSettle && <button className="btn btn-pos mt-4" onClick={onSettle}>Accept &amp; Settle to unlock</button>}
          </div>
        </section>
      )}
    </div>
  );
}

function BottomSheet({ task, mode, setMode, onClose }: { task: Task; mode: SheetMode; setMode: (m: SheetMode) => void; onClose: () => void }) {
  const [full, setFull] = useState(false);
  const { tx, isClient, settle } = useSettle(task);
  const settled = isSettled(task);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  useEffect(() => { if (settled && mode === "preview") setMode("full"); }, [settled, mode, setMode]);
  const onSettle = task.status === 3 && isClient && !tx.pending ? async () => { if (await settle()) setMode("full"); } : undefined;
  const tabs: { id: SheetMode; label: string; disabled?: boolean }[] = [
    { id: "preview", label: "Preview", disabled: !task.auditReportURI },
    { id: "full", label: "Full audit", disabled: !settled },
    { id: "trace", label: "Live trace" },
  ];
  return createPortal(
    <div className="fixed inset-0 z-50" role="dialog" aria-modal="true" aria-label={`Task #${task.id}`}>
      <button className="absolute inset-0 cursor-default bg-black/55" aria-label="Close" onClick={onClose} />
      <section className={`sheet ${full ? "sheet-full" : ""}`}>
        <div className="sheet-grip" />
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-6 py-3">
          <div className="flex min-w-0 items-center gap-3">
            <h2 className="truncate text-[15px] font-semibold text-ink">Task #{task.id.toString()} · {describeSpec(task.targetCodeOrSpec).title}</h2>
            <StateText s={ledgerState(task, false)} />
          </div>
          <div className="flex items-center gap-4">
            {tabs.map((t) => (
              <button key={t.id} className={`sheet-tab ${mode === t.id ? "is-active" : ""}`} disabled={t.disabled} onClick={() => setMode(t.id)}>{t.label}</button>
            ))}
            <button className="btn btn-sm" onClick={() => setFull((f) => !f)}>{full ? "Collapse" : "Expand"}</button>
            <button className="btn btn-sm" onClick={onClose}>Close</button>
          </div>
        </div>
        <div className="flex-1 overflow-y-auto px-6 py-5">
          {mode === "trace" ? (
            <ProofBody task={task} />
          ) : !task.auditReportURI ? (
            <p className="text-sm text-muted">No deliverable submitted yet.</p>
          ) : mode === "full" && settled ? (
            <ReportBody uri={task.auditReportURI} />
          ) : (
            <PreviewBody task={task} onSettle={onSettle} onViewFull={() => setMode("full")} />
          )}
          {tx.pending && <p className="mt-3 text-xs text-muted">Settling on-chain: the pool is repaid first, then the agent…</p>}
          {tx.error && <p className="mt-3 text-xs text-neg">{tx.error}</p>}
          {task.status === 3 && !isClient && mode === "preview" && <p className="mt-3 text-xs text-muted">Connect the client wallet that locked this task to Accept &amp; Settle.</p>}
        </div>
      </section>
    </div>,
    document.body,
  );
}

function FiveActs({ task, proof }: { task: Task; proof?: Proof }) {
  const { profile } = useNetwork();
  const cctp = parseTransferSpec(task.targetCodeOrSpec);
  const cpq = useCctpCheckpoint(task.id.toString(), !!cctp, task.status <= 2);
  const esc = proof?.escalation;
  const loop = proof?.loops.find((l) => l.kind === "escalation");
  const failover = proof?.loops.find((l) => l.kind === "failover" && l.callbackTx);
  if (cctp) {
    const cp = cpq.data;
    const B = profile.basescanUrl;
    const DST = cp?.explorers?.dst ?? B;
    const bridge = cctp.mode === "CROSS_CHAIN_BRIDGE";
    type Step = { label: string; hash?: string; base: string; chain: string };
    const steps: Step[] = [
      { label: "Lock", hash: proof?.createdTx, base: B, chain: "base" },
      bridge
        ? { label: "Burn", hash: cp?.burn?.tx, base: B, chain: "base" }
        : { label: "Send", hash: cp?.delivery?.tx, base: B, chain: "base" },
    ];
    if (failover) steps.push({ label: "Failover", hash: failover.reactiveTx, base: profile.reactscanUrl, chain: "lasna" });
    if (bridge) steps.push({ label: "Mint & Delivery", hash: cp?.delivery?.tx ?? cp?.mint?.tx, base: DST, chain: cctp.dst });
    steps.push({ label: "Settlement", hash: cp?.settle?.tx ?? proof?.settledTx, base: B, chain: "base" });
    return (
      <div className="xcard">
        <div className="xcard-title">{bridge ? "Bridge" : "Transfer"} Timeline</div>
        <div className="stepper">
          {steps.map((st, i) => (
            <div key={st.label} className="stepper-step">
              <div className="stepper-node">{steps.every((x) => x.hash) || st.hash ? <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 6.2 5 8.7l4.5-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg> : <span className="stepper-dot" />}</div>
              {i < steps.length - 1 && <div className="stepper-line" aria-hidden="true" />}
              <div className="mt-2 flex items-center gap-1.5 text-[12px] font-medium text-ink">
                <span className="text-muted-2">{i + 1}.</span> {st.label} <ChainPill chain={st.chain} />
              </div>
              <div className="mt-0.5 text-xs">
                <HashLink hash={st.hash} base={st.base} />
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }
  type Act = { label: string; hash?: string; base: string; extra?: string };
  const acts: Act[] = [{ label: "1 · Lock", hash: proof?.createdTx, base: profile.basescanUrl }];
  if (esc?.requestTx) acts.push({ label: "2 · Escalation", hash: esc.requestTx, base: profile.basescanUrl });
  if (loop?.reactiveTx) acts.push({ label: esc?.declined ? "3 · Reactive · declined" : "3 · Reactive → advance", hash: loop.reactiveTx, base: profile.reactscanUrl, extra: esc?.advanceTx });
  if (esc?.specialistTx) acts.push({ label: `${acts.length + 1} · x402 specialist`, hash: esc.specialistTx, base: profile.basescanUrl });
  acts.push({ label: `${acts.length + 1} · Settlement`, hash: proof?.settledTx, base: profile.basescanUrl });
  const waterfall = esc?.repaid && esc.agentNet
    ? `FloatPool waterfall: pool repaid ${formatUsdc(BigInt(esc.repaid))} USDC first · agent net ${formatUsdc(BigInt(esc.agentNet))} USDC`
    : esc?.principal && !proof?.settledTx
      ? `Open advance: ${formatUsdc(BigInt(esc.principal))} USDC + ${formatUsdc(BigInt(esc.fee ?? "0"))} fee, repaid first at settlement`
      : "";
  return (
    <div className="xcard">
      <div className="xcard-title">{esc?.requestTx ? "5-act proof ledger" : "Proof timeline"}</div>
      <div className="grid grid-cols-2 gap-x-6 gap-y-2" style={{ gridTemplateColumns: `repeat(${Math.min(acts.length, 5)}, minmax(0, 1fr))` }}>
        {acts.map((a) => (
          <div key={a.label} className="min-w-0">
            <div className="text-[11px] text-muted-2">{a.label}</div>
            <div className="flex flex-col text-xs">
              {a.hash ? <TxLink hash={a.hash} base={a.base} /> : <span className="mono text-muted-2">—</span>}
              {a.extra && <span className="text-muted-2">advance <TxLink hash={a.extra} base={profile.basescanUrl} /></span>}
            </div>
          </div>
        ))}
      </div>
      {(waterfall || failover) && (
        <div className="mt-2 text-xs text-muted">
          {waterfall}
          {failover && <>{waterfall ? " · " : ""}Reactive failover <TxLink hash={failover.callbackTx} base={profile.basescanUrl} /></>}
        </div>
      )}
    </div>
  );
}

const HOP_KIND_LABEL: Record<string, string> = {
  failover: "Reactive Failover Handoff",
  autoRelease: "Trustless Auto-Settlement",
  escalation: "Reactive Escalation",
  refund: "Reactive Refund",
};

/** Card 3 of the expanded drawer: one horizontal 3-hop row per reactive loop. */
function AiRecoveryRow({ ai }: { ai: AiRecovery }) {
  const shortAction = ai.action.replace("RESUME_FROM_", "RESUME ");
  return (
    <div className="ai-rec">
      <div className="flex flex-wrap items-center gap-2">
        <span className="ai-model-pill mono">{ai.model}</span>
        <span className="ai-action-badge">{shortAction}{ai.doubleBurnPrevented ? " · Double-burn prevented" : ""}</span>
        <span className="text-[10.5px] text-muted-2">{ai.latencyMs}ms{ai.decidedBy === "FALLBACK" ? " · fallback" : " · live model"}</span>
      </div>
      <div className="mt-1.5 text-[11.5px] leading-snug text-ink-2">{ai.reasoning}</div>
      <div className="mt-1.5 flex items-center gap-1 text-[10.5px] text-muted-2">
        <span className="mono" title={ai.decisionHash}>sha256:{ai.decisionHash.slice(0, 12)}…{ai.decisionHash.slice(-6)}</span>
        <CopyBtn value={ai.decisionHash} />
        {ai.triggeredByTx && <span className="ml-1">· triggered by <HashLink hash={ai.triggeredByTx} base="https://sepolia.basescan.org" /></span>}
      </div>
    </div>
  );
}

function HopProofCard({ proof, task }: { proof?: Proof; task?: Task }) {
  const { profile } = useNetwork();
  const cctpLive = task ? !!parseTransferSpec(task.targetCodeOrSpec) : false;
  const cpq = useCctpCheckpoint(task?.id.toString() ?? "", cctpLive && !!task, (task?.status ?? 4) <= 2);
  const ai = cpq.data?.aiRecovery;
  const loops = (proof?.loops ?? []).filter((l) => l.reactiveTx || l.callbackTx);
  if (!loops.length) return null;
  return (
    <div className="xcard">
      <div className="xcard-title">3-Hop Reactive Proof</div>
      <div className="space-y-3.5">
        {loops.map((l, i) => {
          const cronOrigin = l.originChainId !== undefined && l.originChainId !== profile.baseChain.id;
          const hops = [
            { label: cronOrigin ? "Hop 1 · CRON tick" : "Hop 1 · Origin", chain: cronOrigin ? "lasna" : "base", hash: l.originTx, base: cronOrigin ? profile.reactscanUrl : profile.basescanUrl },
            { label: "Hop 2 · react()", chain: "lasna", hash: l.reactiveTx, base: profile.reactscanUrl },
            { label: "Hop 3 · Callback", chain: "base", hash: l.callbackTx, base: profile.basescanUrl },
          ];
          return (
            <Fragment key={i}>
            <div className="hopsub">
              <div className="hoprow-title">{HOP_KIND_LABEL[l.kind] ?? l.kind}</div>
              <div className="hoprow-hops">
                {hops.map((h, j) => (
                  <Fragment key={h.label}>
                    {j > 0 && <span className="hop-arrow" aria-hidden="true">→</span>}
                    <div className="hopcard">
                      <div className="flex items-center gap-1.5 text-[11px] text-muted-2">{h.label} <ChainPill chain={h.chain} /></div>
                      <div className="mt-0.5 text-xs"><HashLink hash={h.hash} base={h.base} /></div>
                    </div>
                  </Fragment>
                ))}
              </div>
              {l.latency && (
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  <span className="lat-chip">origin→react <b>{l.latency.originToReactSec}s</b></span>
                  <span className="lat-chip">react→callback <b>{l.latency.reactToCallbackSec}s</b></span>
                  <span className="lat-chip">total loop <b>{l.latency.totalReactiveLoopSec}s</b></span>
                  <span className="text-[10px] text-muted-2">· measured from RPC block timestamps</span>
                </div>
              )}
            </div>
            {l.kind === "failover" && ai && <AiRecoveryRow ai={ai} />}
            </Fragment>
          );
        })}
      </div>
    </div>
  );
}

function Expanded({ task, proof, onSheet, onOpenLive }: { task: Task; proof?: Proof; onSheet: (m: SheetMode) => void; onOpenLive?: (id: bigint) => void }) {
  const { profile } = useNetwork();
  const { address } = useAccount();
  const { tx, isClient, settle } = useSettle(task);
  const { signMessageAsync } = useSignMessage();
  const preview = useReportPreview(task.auditReportURI, !!task.auditReportURI);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [refundResult, setRefundResult] = useState<RefundStatus | null>(null);
  const [showPrompt, setShowPrompt] = useState(false);
  const spec = describeSpec(task.targetCodeOrSpec);
  const cctp = parseTransferSpec(task.targetCodeOrSpec);
  const prompt = cctp
    ? cctpInstruction(task.targetCodeOrSpec)
    : task.targetCodeOrSpec.replace(/^\[snowmoon:capability=[a-z-]+\]\s*/, "");
  const failedOver = task.status === 2 || !!proof?.loops.some((l) => l.kind === "failover" && l.callbackTx);
  const worker = failedOver ? task.backupAgent : task.primaryAgent;
  const expected = reportHash(task.auditReportURI);
  const exec = proof?.execution;
  const verification = !task.auditReportURI
    ? "PENDING · NOT SUBMITTED"
    : preview.data === null
      ? "ON-CHAIN HASH ONLY"
      : preview.data
        ? `${expected && expected === preview.data.sha256 ? "SHA-256 VERIFIED" : "HASH MISMATCH"}${exec ? (exec.attested ? " · NEAR AI ATTESTED" : " · NOT ATTESTED") : ""}`
        : "CHECKING…";
  const meta: { k: string; v: string }[] = [
    { k: "Task ID", v: `#${task.id}` },
    { k: "Worker", v: `${failedOver ? "Backup" : "Primary"} ${shortAddr(worker)}` },
    ...(cctp
      ? [
          { k: "Recipient", v: shortAddr(cctp.recipient) },
          { k: "Route", v: cctp.mode === "CROSS_CHAIN_BRIDGE" ? `${chainShort(cctp.src)} → ${chainShort(cctp.dst)}` : chainShort(cctp.dst) },
        ]
      : [{ k: "Capability", v: `${capabilityById(spec.capability).label} · ${(profile.tiers[task.tier] ?? profile.tiers[0]).label}` }]),
    { k: "Verification", v: verification },
    { k: "Report SHA-256", v: preview.data ? `${preview.data.sha256.slice(0, 8)}…${preview.data.sha256.slice(-6)}` : expected ? `${expected.slice(0, 8)}…${expected.slice(-6)}` : "—" },
  ];
  const reject = async () => {
    setBusy(true);
    setErr("");
    try {
      const text = reason.trim().slice(0, 500);
      if (!text) { setErr("A rejection reason is required."); return; }
      let body: Record<string, unknown>;
      if (profile.id === "testnet") {
        if (!address) throw new Error("Connect the external wallet that owns this Circle Agent Wallet.");
        body = await postCircleExec(profile.agentUrl, address, "reject", { taskId: task.id.toString(), reason: text }, signMessageAsync);
      } else {
        const signature = await signMessageAsync({ message: `SnowMoon Omni: reject delivery of task #${task.id}\nReason: ${text}` });
        const res = await fetch(`${profile.agentUrl}/reports/${task.id}/dispute`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature, reason: text }) });
        body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(String(body.error || `agent responded ${res.status}`));
      }
      setRefundResult((body.refund as RefundStatus | null) ?? null);
      setRejecting(false);
      await preview.refetch();
    } catch (e) {
      setErr((e as Error).message.split("\n")[0] ?? "Reject failed");
    } finally {
      setBusy(false);
    }
  };
  const download = () => downloadReport(task).catch((e: Error) => setErr(e.message));
  return (
    <div className="space-y-3.5 py-1">
      <div className="xcard">
        <div className="flex items-center gap-3">
          <div className="xcard-title !mb-0">Execution Details</div>
          <button type="button" className="promptpill" onClick={() => setShowPrompt((v) => !v)}>{showPrompt ? "Hide prompt" : "Show prompt"}</button>
        </div>
        {showPrompt && <pre className="mono mt-2.5 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-xl bg-black/[0.03] px-3.5 py-2.5 text-[11.5px] text-ink-2 dark:bg-white/[0.04]">{prompt.slice(0, 2400)}</pre>}
        <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3 lg:grid-cols-6">
          {meta.map((m) => (
            <div key={m.k} className="min-w-0">
              <div className="sheet-label !mb-1">{m.k}</div>
              {m.k === "Worker" ? (
                <div className="flex items-center gap-1.5 text-xs text-ink-2">
                  <span className={`wrole ${failedOver ? "wrole-backup" : "wrole-primary"}`}>{failedOver ? "Backup" : "Primary"}</span>
                  <AddrLink addr={worker} base={profile.basescanUrl} />
                </div>
              ) : m.k === "Recipient" && cctp ? (
                <div className="text-xs text-ink-2"><AddrLink addr={cctp.recipient} base={profile.basescanUrl} /></div>
              ) : m.k === "Report SHA-256" && m.v !== "—" ? (
                <div className="flex items-center gap-1 text-xs text-ink-2">
                  <span className="mono text-[11.5px]" title={preview.data?.sha256 ?? expected ?? ""}>{m.v}</span>
                  <CopyBtn value={preview.data?.sha256 ?? expected ?? m.v} />
                </div>
              ) : (
                <div className={`mono text-[11.5px] leading-snug text-ink-2 ${m.k === "Route" ? "whitespace-nowrap" : "[overflow-wrap:anywhere]"}`} title={m.v}>{m.v}</div>
              )}
            </div>
          ))}
        </div>
      </div>
      <FiveActs task={task} proof={proof} />
      <HopProofCard proof={proof} task={task} />
      {preview.data?.dispute && (
        <p className="text-xs text-neg">Rejected by the client {new Date(preview.data.dispute.at).toLocaleString()}: {preview.data.dispute.reason || "no reason given"} (signed dispute recorded by the agent)</p>
      )}
      {refundResult?.state === "paid" && (
        <p className="text-xs text-ink-2">Refund sent · <TxLink hash={refundResult.tx} base={profile.basescanUrl} /></p>
      )}
      {refundResult?.state === "pending" && (
        <p className="text-xs text-muted">Refund pending — paid once the escrow releases</p>
      )}
      {rejecting && (
        <div className="flow space-y-2 px-4 py-3">
          <textarea className="w-full resize-none bg-transparent text-sm text-ink outline-none" rows={2} maxLength={500} placeholder="Why are you rejecting this delivery?" value={reason} onChange={(e) => setReason(e.target.value)} />
          <p className="text-[11px] text-muted-2">Your wallet signs the rejection and the agent records it as a dispute. The agent refunds the full budget; if its balance is low, refund processing waits until escrow releases funds.</p>
          <div className="flex gap-2">
            <button className="btn btn-sm btn-neg" disabled={busy || !reason.trim()} onClick={reject}>{busy ? "Signing…" : "Sign & Reject"}</button>
            <button className="btn btn-sm" onClick={() => setRejecting(false)}>Cancel</button>
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {task.status === 3 && !preview.data?.dispute && (
          <>
            <button className="btn btn-sm btn-pos" disabled={!isClient || !!tx.pending} title={!isClient ? "Only the client who locked this task can settle it" : undefined} onClick={async () => { if (await settle()) onSheet("full"); }}>
              {tx.pending ? "Settling…" : "Accept & Settle"}
            </button>
            <button className="btn btn-sm btn-neg" disabled={!isClient || !!preview.data?.dispute} onClick={() => setRejecting(true)}>Reject</button>
            <button className="btn btn-sm" onClick={() => onSheet("preview")}>Preview</button>
          </>
        )}
        {isSettled(task) && !cctp && (
          <>
            <button className="btn btn-sm" disabled={!task.auditReportURI} onClick={download}>Download Report</button>
            <button className="btn btn-sm" disabled={!task.auditReportURI} onClick={() => onSheet("full")}>View Full Audit</button>
          </>
        )}
        {onOpenLive && task.status <= 2 && <button className="btn btn-sm" onClick={() => onOpenLive(task.id)}>Open terminal</button>}
      </div>
      {(tx.error || err) && <p className="text-xs text-neg">{tx.error || err}</p>}
    </div>
  );
}

function Row({ task, expanded, onToggle, onSheet, onOpenLive }: { task: Task; expanded: boolean; onToggle: () => void; onSheet: (t: Task, m: SheetMode) => void; onOpenLive?: (id: bigint) => void }) {
  const { data: proof } = useProof(task);
  const { tx, isClient, settle } = useSettle(task);
  const preview = useReportPreview(task.auditReportURI, task.status === 3 && !!task.auditReportURI);
  const [err, setErr] = useState("");
  const failedOver = task.status === 2 || !!proof?.loops.some((l) => l.kind === "failover" && l.callbackTx);
  const worker = failedOver ? task.backupAgent : task.primaryAgent;
  const title = describeSpec(task.targetCodeOrSpec).title;
  const cctpRow = parseTransferSpec(task.targetCodeOrSpec);
  const rowTitle = cctpRow
    ? cctpRow.mode === "CROSS_CHAIN_BRIDGE"
      ? `Bridge ${cctpRow.amount} ${cctpRow.asset ?? "USDC"} · ${chainLabel(cctpRow.src)} → ${chainLabel(cctpRow.dst)}`
      : `Send ${cctpRow.amount} ${cctpRow.asset ?? "USDC"} · ${chainLabel(cctpRow.dst)}`
    : title;
  const state = ledgerState(task, !!preview.data?.dispute);
  let action: React.ReactNode = null;
  if (task.status === 3 && !preview.data?.dispute) {
    action = (
      <button className="btn btn-sm btn-pos" disabled={!isClient || !!tx.pending} title={!isClient ? "Only the client who locked this task can settle it" : undefined} onClick={async () => { if (await settle()) onSheet(task, "full"); }}>
        {tx.pending ? "Settling…" : "Accept & Settle"}
      </button>
    );
  } else if (isSettled(task)) {
    action = parseTransferSpec(task.targetCodeOrSpec)
      ? <button className="btn btn-sm" onClick={() => onSheet(task, "trace")}>Live Trace</button>
      : <button className="btn btn-sm" disabled={!task.auditReportURI} onClick={() => downloadReport(task).catch((e: Error) => setErr(e.message))}>Download</button>;
  } else if (task.status <= 2) {
    action = <button className="btn btn-sm" onClick={() => (onOpenLive ? onOpenLive(task.id) : onSheet(task, "trace"))}>Live</button>;
  }
  return (
    <Fragment>
      <tr className={`ledger-row ${expanded ? "is-open" : ""}`} onClick={onToggle}>
        <td>
          <div className="flex min-w-0 items-center gap-2.5 whitespace-nowrap">
            <span className="max-w-[380px] truncate font-medium text-ink" title={title}>{rowTitle}</span>
            <span className="mono text-[11px] text-muted-2">#{task.id}</span>
          </div>
        </td>
        <td className="mono whitespace-nowrap text-muted">{shortAddr(worker)}</td>
        <td className="num whitespace-nowrap text-ink">
          {cctpRow ? (
            <div className="leading-tight">
              <div>{cctpRow.amount} {cctpRow.asset ?? "USDC"}</div>
              <div className="text-[10.5px] font-normal text-muted-2">{formatUsdc(task.budget)} fee</div>
            </div>
          ) : `${formatUsdc(task.budget)} USDC`}
        </td>
        <td className="whitespace-nowrap">
          <div className="flex items-center gap-1.5">
            {state.label === "AUTO-SETTLED"
              ? <span className="lpill lpill-green">AUTO-SETTLED</span>
              : <StateText s={state} />}
            {failedOver && <span className="lpill lpill-red">CRON FAILOVER</span>}
          </div>
        </td>
        <td onClick={(e) => e.stopPropagation()}>
          <div className="flex items-center justify-end gap-2 whitespace-nowrap">
            {action}
            <Chevron open={expanded} onClick={onToggle} />
          </div>
          {(tx.error || err) && <div className="mt-1 max-w-[260px] truncate text-right text-[11px] text-neg" title={tx.error || err}>{tx.error || err}</div>}
        </td>
      </tr>
      {expanded && (
        <tr className="ledger-expand">
          <td colSpan={5}><Expanded task={task} proof={proof} onSheet={(m) => onSheet(task, m)} onOpenLive={onOpenLive} /></td>
        </tr>
      )}
    </Fragment>
  );
}

/** Standalone center sheet for opening a task's details from anywhere (e.g. the terminal task list). */
export function TaskSheet({ task, onClose, initial }: { task: Task; onClose: () => void; initial?: SheetMode }) {
  const [mode, setMode] = useState<SheetMode>(initial ?? (isSettled(task) ? "full" : "preview"));
  return <BottomSheet task={task} mode={mode} setMode={setMode} onClose={onClose} />;
}

export function useDrawer() {
  const [state, setState] = useState<{ id: bigint; mode: DrawerMode } | null>(null);
  return { state, open: (t: Task, mode: DrawerMode) => setState({ id: t.id, mode }), close: () => setState(null) };
}

export function AuditsLedger({ onOpenLive }: { onOpenLive?: (id: bigint) => void } = {}) {
  const { profile } = useNetwork();
  const { data, isLoading, error } = useTasks();
  const [expanded, setExpanded] = useState<string | null>(null);
  const [sheet, setSheet] = useState<{ id: bigint; mode: SheetMode } | null>(null);
  const active = sheet && data?.tasks.find((t) => t.id === sheet.id);
  const setMode = useCallback((mode: SheetMode) => setSheet((s) => (s ? { ...s, mode } : s)), []);
  const close = useCallback(() => setSheet(null), []);

  return (
    <section className="card !px-0 !pb-2">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 px-6">
        <h2 className="card-title">Jobs &amp; Escrow Ledger</h2>
        <span className="text-xs text-muted-2">{data ? `${data.count} job${data.count === 1 ? "" : "s"} on ${profile.baseLabel}` : `Reading ${profile.baseLabel}…`}</span>
      </div>
      <div className="table-wrap">
        <table className="ledger">
          <thead>
            <tr><th>Job</th><th>Worker</th><th>Amount</th><th>State</th><th className="!text-right">Action</th></tr>
          </thead>
          <tbody>
            {!profile.escrowAddress ? (
              <tr><td colSpan={5} className="empty-row">Escrow address is not configured for this profile.</td></tr>
            ) : error ? (
              <tr><td colSpan={5} className="empty-row !text-neg">Could not read the escrow: {(error as Error).message.split("\n")[0]}</td></tr>
            ) : isLoading ? (
              <tr><td colSpan={5} className="empty-row">Loading jobs…</td></tr>
            ) : !data?.tasks.length ? (
              <tr><td colSpan={5} className="empty-row">No jobs yet. {profile.canMint ? "Mint Test USDC" : "Fund your wallet with USDC"} and send a task from the composer.</td></tr>
            ) : (
              data.tasks.map((t) => {
                const key = t.id.toString();
                return (
                  <Row
                    key={key}
                    task={t}
                    expanded={expanded === key}
                    onToggle={() => setExpanded((e) => (e === key ? null : key))}
                    onSheet={(task, mode) => setSheet({ id: task.id, mode })}
                    onOpenLive={onOpenLive}
                  />
                );
              })
            )}
          </tbody>
        </table>
      </div>
      {active && <BottomSheet task={active} mode={sheet!.mode} setMode={setMode} onClose={close} />}
    </section>
  );
}

/** Collapsed-by-default ledger under the workspace, so the composer stays uncluttered. */
export function LedgerFold({ onOpenLive }: { onOpenLive?: (id: bigint) => void }) {
  const [open, setOpen] = useState(false);
  const { data } = useTasks();
  return (
    <div className="mx-auto w-full max-w-[1080px] px-5 pb-10 sm:px-7">
      <div className="ledger-fold cursor-pointer" role="button" tabIndex={0} aria-expanded={open} onClick={() => setOpen((o) => !o)} onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && setOpen((o) => !o)}>
        <span>Jobs &amp; Escrow Ledger</span>
        <span className="text-xs font-normal text-muted-2">{data ? `${data.count} job${data.count === 1 ? "" : "s"}` : ""}</span>
        <span className="ml-auto"><Chevron open={open} label={open ? "Hide ledger" : "Show ledger"} /></span>
      </div>
      {open && <div className="mt-3"><AuditsLedger onOpenLive={onOpenLive} /></div>}
    </div>
  );
}
