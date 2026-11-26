"use client";

import { useEffect, useRef, useState } from "react";
import { useAccount } from "wagmi";
import { useSignMessage } from "@/lib/walletChain";
import { sessionPost } from "@/lib/session";
import { escrowAbi, type Task } from "@/lib/abi";
import { ATTACHMENT_ACCEPT, readAttachedFiles, type ReadAttachment } from "@/lib/attachments";
import { capabilityById, describeSpec, parseTransferSpec } from "@/lib/capabilities";
import { formatDuration, formatUsdc, shortAddr } from "@/lib/format";
import {
  postCircleExec,
  useAgentControl,
  useAgentStatus,
  useChainNow,
  useCctpCheckpoint,
  useCircleUserWallet,
  useProof,
  useReportPreview,
  useTaskState,
  useTx,
  type RefundStatus,
} from "@/lib/hooks";
import { useNetwork } from "@/lib/network-provider";
import { TaskSheet } from "./AuditsLedger";
import { Icon } from "./Icons";
import { Countdown, ProofLedger, TxLink } from "./TaskBoard";
import { TransferExecutionSheet, TransferExecutionSummary } from "./TransferExecutionSummary";

const QUICK_REASONS = [
  "Incomplete audit / source not analyzed",
  "Missed vulnerability",
  "Low quality / generic report",
];

export function PinnedTask({ task }: { task: Task }) {
  const { profile } = useNetwork();
  const { address } = useAccount();
  const { signMessageAsync } = useSignMessage();
  const { data: agent } = useAgentStatus();
  const { data: proof, isLoading: proofLoading } = useProof(task);
  const transferSpec = parseTransferSpec(task.targetCodeOrSpec);
  const { data: cctpCheckpoint } = useCctpCheckpoint(task.id.toString(), !!transferSpec, task.status <= 4);
  const now = useChainNow();
  const tx = useTx();
  const control = useAgentControl();
  const taskState = useTaskState(task.id.toString(), task.status <= 2);
  const preview = useReportPreview(task.auditReportURI, !!task.auditReportURI);
  const fileInput = useRef<HTMLInputElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [showCode, setShowCode] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [quickReason, setQuickReason] = useState("");
  const [customReason, setCustomReason] = useState("");
  const [resumeFiles, setResumeFiles] = useState<ReadAttachment[]>([]);
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState(false);
  const [localRefund, setLocalRefund] = useState<RefundStatus | null>(null);
  const [cancelled, setCancelled] = useState(false);

  useEffect(() => {
    setExpanded(false);
    setShowCode(false);
    setSheetOpen(false);
    setRejecting(false);
    setQuickReason("");
    setCustomReason("");
    setResumeFiles([]);
    setActionError("");
    setLocalRefund(null);
    setCancelled(false);
  }, [task.id]);

  const { data: circleUser } = useCircleUserWallet();
  const isClient = profile.id === "testnet"
    ? circleUser?.wallet?.address.toLowerCase() === task.client.toLowerCase()
    : !!address && address.toLowerCase() === task.client.toLowerCase();
  const failedOver = task.status === 2 || !!proof?.loops.some((loop) => loop.kind === "failover" && loop.callbackTx);
  const primaryHealth = agent?.agentDetails?.primary;
  const primaryJob = [...(agent?.activeTasks ?? []), ...(agent?.recentTasks ?? [])]
    .find((job) => job.taskId === task.id.toString());
  const execution = proof?.execution ?? (primaryJob?.engine && primaryJob.model
    ? { engine: primaryJob.engine, model: primaryJob.model, attested: primaryJob.attested === true }
    : undefined);
  const refund = taskState.data?.refund ?? preview.data?.refund ?? localRefund ?? null;
  const actionRequired = !!taskState.data?.actionRequired;
  const statusText = task.status === 6 || refund?.state === "paid"
    ? "Refunded"
    : actionRequired
      ? "Action Required"
      : task.status <= 2
        ? "In Progress"
        : task.status === 3
          ? "Delivered"
          : "Settled";
  const deadline = taskState.data?.executionDeadline ?? Number(task.executionDeadline);
  const deadlineLeft = deadline - now;
  const reason = customReason.trim() || quickReason.trim();
  const taskTitle = describeSpec(task.targetCodeOrSpec).title;
  const capability = capabilityById(describeSpec(task.targetCodeOrSpec).capability);
  const taskType = transferSpec?.mode === "DIRECT_TRANSFER" ? "Direct Transfer" : transferSpec ? "Cross-Chain Bridge" : capability.label;

  async function pickResumeFiles(list: FileList | null) {
    if (!list?.length) return;
    setActionError("");
    try {
      if (resumeFiles.length + list.length > 10) throw new Error("Choose no more than 10 files.");
      if ([...list].some((file) => file.size > 240_000)) throw new Error("Each file must be no larger than 240 KB.");
      const files = await readAttachedFiles(list);
      const next = [...resumeFiles, ...files].slice(0, 10);
      if (next.some((file) => file.content.length > 60_000)) throw new Error("Each file is limited to 60000 characters.");
      if (next.reduce((total, file) => total + file.content.length, 0) > 200_000) throw new Error("Files are limited to 200000 total characters.");
      setResumeFiles(next);
    } catch (error) {
      setActionError((error as Error).message);
    }
  }

  async function resumeAudit() {
    if (!resumeFiles.length) return;
    setBusy(true);
    setActionError("");
    try {
      const message = `SnowMoon Omni: resume task #${task.id}\nFiles: ${resumeFiles.map((file) => file.name).join(", ")}`;
      const files = resumeFiles.map(({ name, content }) => ({ name, content }));
      const response = profile.id === "testnet" && address
        ? await sessionPost(profile.agentUrl, `/tasks/${task.id}/resume`, address, { files }, signMessageAsync)
        : await fetch(`${profile.agentUrl}/tasks/${task.id}/resume`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ files, signature: await signMessageAsync({ message }) }),
        });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || `agent responded ${response.status}`);
      setResumeFiles([]);
      await taskState.refetch();
    } catch (error) {
      setActionError((error as Error).message.split("\n")[0] || "Resume failed");
    } finally {
      setBusy(false);
    }
  }

  async function rerunPreflight() {
    setBusy(true);
    setActionError("");
    try {
      const response = profile.id === "testnet" && address
        ? await sessionPost(profile.agentUrl, `/tasks/${task.id}/restart`, address, {}, signMessageAsync)
        : await fetch(`${profile.agentUrl}/tasks/${task.id}/restart`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ signature: await signMessageAsync({ message: `SnowMoon Omni: restart task #${task.id}` }) }),
        });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || `agent responded ${response.status}`);
      await taskState.refetch();
    } catch (error) {
      setActionError((error as Error).message.split("\n")[0] || "Re-run failed");
    } finally {
      setBusy(false);
    }
  }

  async function cancelTask() {
    setBusy(true);
    setActionError("");
    try {
      const response = profile.id === "testnet" && address
        ? await sessionPost(profile.agentUrl, `/tasks/${task.id}/cancel`, address, {}, signMessageAsync)
        : await fetch(`${profile.agentUrl}/tasks/${task.id}/cancel`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ signature: await signMessageAsync({ message: `SnowMoon Omni: cancel task #${task.id} and refund` }) }),
        });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || `agent responded ${response.status}`);
      setCancelled(true);
      await taskState.refetch();
    } catch (error) {
      setActionError((error as Error).message.split("\n")[0] || "Cancel failed");
    } finally {
      setBusy(false);
    }
  }

  async function rejectDelivery() {
    setActionError("");
    if (!reason) return;
    setBusy(true);
    try {
      let body: Record<string, unknown>;
      if (profile.id === "testnet") {
        if (!address) throw new Error("Connect the external wallet that owns this Circle Agent Wallet.");
        body = await postCircleExec(profile.agentUrl, address, "reject", { taskId: task.id.toString(), reason }, signMessageAsync);
      } else {
        const signature = await signMessageAsync({
          message: `SnowMoon Omni: reject delivery of task #${task.id}\nReason: ${reason}`,
        });
        const response = await fetch(`${profile.agentUrl}/reports/${task.id}/dispute`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ signature, reason }),
        });
        body = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(String(body.error || `agent responded ${response.status}`));
      }
      setLocalRefund((body.refund as RefundStatus | null) ?? null);
      setRejecting(false);
      await preview.refetch();
    } catch (error) {
      setActionError((error as Error).message.split("\n")[0] || "Refund request failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="ops-card" aria-label={`Pinned task ${task.id}`}>
      <div className="ops-head">
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <span className="ops-title truncate" title={taskTitle}>{taskTitle}</span>
            <span className={actionRequired ? "text-neg" : "badge"}>{statusText}</span>
          </div>
          <div className="mt-1 text-[11px] text-muted-2">Task #{task.id.toString()} · {taskType}</div>
        </div>
        <span className="mono whitespace-nowrap text-ink-2">{formatUsdc(task.budget)} USDC</span>
      </div>

      <div className="mt-3 grid grid-cols-2 gap-2">
        <div className="flow min-w-0 px-3 py-2">
          <div className="text-[11px] text-muted-2">Primary · {failedOver ? "Replaced" : "Active"}</div>
          <div className="mono truncate text-ink-2">{shortAddr(task.primaryAgent)}</div>
          <div className="text-[11px] text-muted-2">Strikes {primaryHealth?.strikes ?? "—"}/2</div>
        </div>
        <div className="flow min-w-0 px-3 py-2">
          <div className="text-[11px] text-muted-2">Backup · {failedOver ? "Active" : "Standby"}</div>
          <div className="mono truncate text-ink-2">{shortAddr(task.backupAgent)}</div>
          <div className="text-[11px] text-muted-2">
            Strikes {agent?.agentDetails?.backup.strikes ?? "—"}/2
          </div>
        </div>
      </div>

      {!transferSpec && <Countdown task={task} now={now} />}

      {actionRequired && transferSpec && (
        <div className="mt-3 border-l-2 border-neg pl-3">
          <div className="text-[12px] font-semibold text-neg">Action Required · Pre-Flight Blocked</div>
          <p className="mt-1 break-words text-xs text-ink-2">{taskState.data?.reason}</p>
          {cancelled || taskState.data?.cancelled ? (
            <p className="mt-2 text-xs text-muted">Cancelled. The escrow refund is expected at the execution deadline.</p>
          ) : (
            <div className="mt-2 flex items-center gap-2 overflow-x-auto whitespace-nowrap">
              <button className="btn btn-sm" disabled={!isClient || busy} onClick={() => void rerunPreflight()}>{busy ? "Checking…" : "Re-run Pre-Flight"}</button>
              <button className="btn btn-sm btn-neg" disabled={!isClient || busy} onClick={() => void cancelTask()}>{busy ? "Cancelling…" : "Cancel & Refund"}</button>
            </div>
          )}
          {actionError && <p className="mt-2 text-xs text-neg">{actionError}</p>}
          <p className="mt-2 text-[11px] text-muted-2">
            If not resolved, the escrow refunds you automatically in {deadlineLeft > 0 ? formatDuration(deadlineLeft) : "now"}.
          </p>
        </div>
      )}

      {actionRequired && !transferSpec && (
        <div className="mt-3 border-l-2 border-neg pl-3">
          <div className="text-[12px] font-semibold text-neg">Action Required · Source Unreachable</div>
          <p className="mt-1 break-words text-xs text-ink-2">{taskState.data?.reason}</p>
          {!!taskState.data?.urls.length && (
            <p className="mt-1 break-all text-[11px] text-muted-2">{taskState.data.urls.join(", ")}</p>
          )}
          {cancelled || taskState.data?.cancelled ? (
            <p className="mt-2 text-xs text-muted">Cancelled. The escrow refund is expected at the execution deadline.</p>
          ) : (
            <>
              <input
                ref={fileInput}
                type="file"
                multiple
                accept={ATTACHMENT_ACCEPT}
                className="hidden"
                onChange={(event) => { void pickResumeFiles(event.target.files); event.target.value = ""; }}
              />
              <div className="mt-2 flex items-center gap-2 overflow-x-auto whitespace-nowrap">
                <button className="btn btn-sm" disabled={!isClient || busy} onClick={() => fileInput.current?.click()}>Choose source files</button>
                <button className="btn btn-sm" disabled={!isClient || !resumeFiles.length || busy} onClick={() => void resumeAudit()}>{busy ? "Resuming…" : "Resume Audit"}</button>
                <button className="btn btn-sm btn-neg" disabled={!isClient || busy} onClick={() => void cancelTask()}>{busy ? "Cancelling…" : "Cancel & Refund"}</button>
              </div>
              {resumeFiles.length > 0 && (
                <div className="mt-2 space-y-1 text-[11px] text-muted">
                  {resumeFiles.map((file, index) => (
                    <div key={`${file.name}-${index}`} className="flex items-center justify-between gap-2">
                      <span className="mono truncate">{file.name}</span>
                      <button className="text-ink-2 underline" onClick={() => setResumeFiles((current) => current.filter((_, i) => i !== index))}>Remove</button>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
          {actionError && <p className="mt-2 text-xs text-neg">{actionError}</p>}
          <p className="mt-2 text-[11px] text-muted-2">
            If not resumed, the escrow refunds you automatically in {deadlineLeft > 0 ? formatDuration(deadlineLeft) : "now"}.
          </p>
        </div>
      )}

      {!transferSpec && task.status === 3 && isClient && !preview.data?.dispute && (
        <div className="mt-3 flex items-center gap-2 overflow-x-auto whitespace-nowrap">
          <button
            className="btn btn-sm btn-pos"
            disabled={!profile.escrowAddress || !!tx.pending}
            onClick={() => tx.send("approve", { address: profile.escrowAddress!, abi: escrowAbi, functionName: "approveWork", args: [task.id] })}
          >
            {tx.pending ? "Settling…" : "Accept & Settle"}
          </button>
          <button className="btn btn-sm" onClick={() => setSheetOpen(true)}>Preview</button>
        </div>
      )}

      <div className="mt-3 flex items-center gap-2 overflow-x-auto whitespace-nowrap">
        <button className="btn btn-sm" onClick={() => setSheetOpen(true)}>
          {transferSpec ? "Execution proof" : task.status <= 2 ? "Continue" : "View Result"}
        </button>
        {refund?.state === "paid" && (
          <span className="text-xs text-ink-2">Refund sent · <TxLink hash={refund.tx} base={profile.basescanUrl} /></span>
        )}
        {refund?.state === "pending" && <span className="text-xs text-muted">Refund pending — paid once the escrow releases</span>}
        {tx.error && <span className="text-xs text-neg">{tx.error}</span>}
      </div>

      <button type="button" className="ops-toggle mt-2" onClick={() => setExpanded((value) => !value)} aria-expanded={expanded}>
        <span>{expanded ? "Hide task details" : "Task details"}</span>
        <span className={`chev ${expanded ? "is-open" : ""}`}><Icon name="chevron" size={14} /></span>
      </button>
      <div className={`overflow-hidden transition-[max-height,opacity] duration-300 ${expanded ? transferSpec ? "max-h-[4000px] opacity-100" : "max-h-[1600px] opacity-100" : "max-h-0 opacity-0"}`}>
        <div className="space-y-3 pt-3">
          {transferSpec ? (
            <>
              <TransferExecutionSummary spec={transferSpec} proof={proof} checkpoint={cctpCheckpoint} />
              <div className="flex items-center gap-2 overflow-x-auto whitespace-nowrap">
                <button className="btn btn-sm btn-neg" disabled={control.pending} onClick={() => void control.call("kill-primary")}>Kill Primary Agent</button>
                {task.status <= 2 && (
                  <button className="btn btn-sm" disabled={control.pending} onClick={() => void control.call("demo/escalate", { taskId: task.id.toString() })}>Trigger Escalation</button>
                )}
              </div>
              {control.error && <p className="text-xs text-neg">{control.error}</p>}
            </>
          ) : (
            <>
              {execution && (
                <div className="text-xs text-ink-2">
                  Primary engine: {execution.engine === "near-ai" ? "NEAR AI" : "Gemini fallback"} · {execution.model} · {execution.attested ? "attested" : "not attested"}
                </div>
              )}
              {proof?.escalation?.specialistModel && (
                <div className="text-xs text-ink-2">
                  Specialist: {proof.escalation.specialistProvider ?? "provider unavailable"} · {proof.escalation.specialistModel}
                  {!!proof.escalation.specialistFallbacks?.length && (
                    <div className="mt-1 break-words text-muted">
                      Fallbacks: {proof.escalation.specialistFallbacks.map((fallback) => `${fallback.model}: ${fallback.reason}`).join("; ")}
                    </div>
                  )}
                </div>
              )}
              {proof?.escalation?.specialistModel && !proof?.escalation.specialistFallbacks?.length && (
                <div className="text-[11px] text-muted-2">Fallbacks: none</div>
              )}
              <ProofLedger proof={proof} loading={proofLoading} />
              <div className="flex items-center gap-2 overflow-x-auto whitespace-nowrap">
                <button className="btn btn-sm" onClick={() => setShowCode((value) => !value)}>{showCode ? "Hide Target Code" : "View Target Code"}</button>
                <button className="btn btn-sm btn-neg" disabled={control.pending} onClick={() => void control.call("kill-primary")}>Kill Primary Agent</button>
                {task.status <= 2 && (
                  <button className="btn btn-sm" disabled={control.pending} onClick={() => void control.call("demo/escalate", { taskId: task.id.toString() })}>Trigger Escalation</button>
                )}
                {task.status === 3 && isClient && (
                  <button className="btn btn-sm btn-neg" disabled={!!preview.data?.dispute || rejecting} onClick={() => setRejecting((value) => !value)}>Reject &amp; Refund</button>
                )}
              </div>
              {showCode && (
                <pre className="flow max-h-64 overflow-auto whitespace-pre-wrap break-words px-3 py-2 text-xs text-ink-2">{task.targetCodeOrSpec}</pre>
              )}
              {rejecting && (
                <div className="flow space-y-2 px-3 py-3">
                  <div className="flex gap-2 overflow-x-auto whitespace-nowrap">
                    {QUICK_REASONS.map((option) => (
                      <button
                        key={option}
                        type="button"
                        className={`text-xs underline underline-offset-4 ${quickReason === option ? "text-ink" : "text-muted"}`}
                        onClick={() => setQuickReason(option)}
                      >
                        {option}
                      </button>
                    ))}
                  </div>
                  <input className="field !py-2 !text-xs" maxLength={500} placeholder="Custom rejection reason" value={customReason} onChange={(event) => setCustomReason(event.target.value)} />
                  <div className="flex items-center gap-2 overflow-x-auto whitespace-nowrap">
                    <button className="btn btn-sm btn-neg" disabled={!reason || !!tx.pending || busy} onClick={() => void rejectDelivery()}>{busy ? "Signing…" : "Sign & Reject"}</button>
                    <button className="btn btn-sm" onClick={() => setRejecting(false)}>Cancel</button>
                  </div>
                </div>
              )}
              {actionError && <p className="text-xs text-neg">{actionError}</p>}
              {control.error && <p className="text-xs text-neg">{control.error}</p>}
            </>
          )}
        </div>
      </div>
      {sheetOpen && (transferSpec
        ? <TransferExecutionSheet spec={transferSpec} proof={proof} checkpoint={cctpCheckpoint} onClose={() => setSheetOpen(false)} />
        : <TaskSheet task={task} onClose={() => setSheetOpen(false)} />)}
    </section>
  );
}
