/**
 * Read-only outbound notification alerts for the rules engine.
 *
 * SECURITY BOUNDARY: this module is strictly one-way. There are no Telegram commands that
 * execute transfers, modify rules, or touch wallets — the only inbound traffic ever parsed is
 * the `/start <code>` deep-link handshake that records a chat_id. Emails are send-only via Resend.
 * Notification failures never affect rule execution: every send is non-blocking and its
 * delivery status is logged in Postgres.
 */
import { randomBytes } from "node:crypto";
import { dbQuery, dbExec } from "./db.js";
import type { AutomationRule } from "./ruleengine.js";

export interface NotificationSettings {
  ownerWallet: string;
  telegramChatId?: string;
  telegramEnabled: boolean;
  emailAddress?: string;
  emailEnabled: boolean;
  telegramLinkedAt?: string;
  updatedAt: string;
}

export interface AlertLinks {
  depositTx?: string;
  lasnaReactTx?: string;
  deliveryTx?: string;
  settlementTx?: string;
}

export interface AlertPayload {
  rule: AutomationRule;
  taskId: string;
  latencySec?: number;
  aiRecovery?: string;
  amountText: string;
  links: AlertLinks;
}

interface NotifierDeps {
  push: (level: "info" | "ok" | "warn" | "alert" | "reactive", text: string) => void;
  basescanUrl: string;
  reactscanUrl: string;
  unichainscanUrl: string;
}

const TELEGRAM_TOKEN = () => (process.env.TELEGRAM_BOT_TOKEN ?? "").trim();
const RESEND_KEY = () => (process.env.RESEND_API_KEY ?? "").trim();
const EMAIL_FROM = () => (process.env.ALERT_EMAIL_FROM ?? "SnowMoon Omni <onboarding@resend.dev>").trim();

export function telegramConfigured(): boolean { return Boolean(TELEGRAM_TOKEN()); }
export function emailConfigured(): boolean { return Boolean(RESEND_KEY()); }

let deps: NotifierDeps;

/** Sync wiring: stores deps and starts the read-only telegram poller (no DB needed). */
export function configureNotifications(d: NotifierDeps): void {
  deps = d;
  startTelegramPolling();
}

/** Schema init — must run after initDb() has created the shared pool. Retries are cheap and idempotent. */
export async function initNotifications(): Promise<void> {
  await dbExec(`create table if not exists notification_settings (
    owner_wallet text primary key,
    telegram_chat_id text,
    telegram_enabled boolean not null default false,
    email_address text,
    email_enabled boolean not null default false,
    telegram_linked_at timestamptz,
    updated_at timestamptz not null default now()
  )`, []).catch(() => 0);
  await dbExec(`create table if not exists notification_deliveries (
    id text primary key,
    owner_wallet text not null,
    rule_id text,
    task_id text,
    channel text not null,
    status text not null,
    error text,
    created_at timestamptz not null default now()
  )`, []).catch(() => 0);
  await dbExec(`alter table automation_runs add column if not exists lasna_tx_hash text`, []).catch(() => 0);
}

// ───────────────────────────── settings CRUD ─────────────────────────────

interface SettingsRow {
  owner_wallet: string; telegram_chat_id: string | null; telegram_enabled: boolean;
  email_address: string | null; email_enabled: boolean; telegram_linked_at: string | null; updated_at: string;
}

const rowToSettings = (r: SettingsRow): NotificationSettings => ({
  ownerWallet: r.owner_wallet,
  telegramChatId: r.telegram_chat_id ?? undefined,
  telegramEnabled: r.telegram_enabled,
  emailAddress: r.email_address ?? undefined,
  emailEnabled: r.email_enabled,
  telegramLinkedAt: r.telegram_linked_at ?? undefined,
  updatedAt: r.updated_at,
});

export async function getSettings(ownerWallet: string): Promise<NotificationSettings> {
  const rows = await dbQuery<SettingsRow>(`select * from notification_settings where owner_wallet = $1`, [ownerWallet.toLowerCase()]);
  if (rows.length) return rowToSettings(rows[0]!);
  return { ownerWallet: ownerWallet.toLowerCase(), telegramEnabled: false, emailEnabled: false, updatedAt: new Date().toISOString() };
}

export async function saveSettings(ownerWallet: string, patch: {
  telegramChatId?: string | null; telegramEnabled?: boolean; emailAddress?: string | null; emailEnabled?: boolean;
}): Promise<NotificationSettings> {
  const cur = await getSettings(ownerWallet);
  const next = {
    telegramChatId: patch.telegramChatId !== undefined ? patch.telegramChatId : cur.telegramChatId ?? null,
    telegramEnabled: patch.telegramEnabled ?? cur.telegramEnabled,
    emailAddress: patch.emailAddress !== undefined ? patch.emailAddress : cur.emailAddress ?? null,
    emailEnabled: patch.emailEnabled ?? cur.emailEnabled,
  };
  await dbExec(
    `insert into notification_settings (owner_wallet, telegram_chat_id, telegram_enabled, email_address, email_enabled, updated_at)
     values ($1, $2, $3, $4, $5, now())
     on conflict (owner_wallet) do update set
       telegram_chat_id = $2, telegram_enabled = $3, email_address = $4, email_enabled = $5, updated_at = now()`,
    [ownerWallet.toLowerCase(), next.telegramChatId, next.telegramEnabled, next.emailAddress, next.emailEnabled],
  );
  return getSettings(ownerWallet);
}

async function logDelivery(ownerWallet: string, ruleId: string | null, taskId: string | null, channel: string, status: string, error?: string): Promise<void> {
  await dbExec(
    `insert into notification_deliveries (id, owner_wallet, rule_id, task_id, channel, status, error) values ($1, $2, $3, $4, $5, $6, $7)`,
    [`nd_${randomBytes(8).toString("hex")}`, ownerWallet.toLowerCase(), ruleId, taskId, channel, status, error ?? null],
  ).catch(() => 0);
}

// ───────────────────────────── Telegram (outbound only) ─────────────────────────────

async function telegramSend(chatId: string, html: string): Promise<{ ok: boolean; error?: string }> {
  const token = TELEGRAM_TOKEN();
  if (!token) return { ok: false, error: "TELEGRAM_BOT_TOKEN is not configured on the backend" };
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: html, parse_mode: "HTML", disable_web_page_preview: true }),
    });
    const body = await r.json().catch(() => ({})) as { ok?: boolean; description?: string };
    if (!r.ok || !body.ok) return { ok: false, error: body.description ?? `telegram api ${r.status}` };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message.slice(0, 140) : String(e).slice(0, 140) };
  }
}

/**
 * Deep-link verification loop. Long-polls getUpdates and records chat_ids ONLY for users who
 * generated a link code in the UI (`/start <code>`). Every other message is ignored — there are
 * no commands, no buttons, no way to trigger anything on-chain from Telegram.
 */
const pendingCodes = new Map<string, { ownerWallet: string; expiresAt: number }>();
let pollingStarted = false;

export function createLinkCode(ownerWallet: string): { code: string; deepLink: string } {
  const code = randomBytes(4).toString("hex").toUpperCase();
  pendingCodes.set(code, { ownerWallet: ownerWallet.toLowerCase(), expiresAt: Date.now() + 10 * 60_000 });
  return { code, deepLink: `https://t.me/SnowMoonOmni_bot?start=${code}` };
}

function startTelegramPolling(): void {
  if (pollingStarted || !TELEGRAM_TOKEN()) return;
  pollingStarted = true;
  let offset = 0;
  const poll = async (): Promise<void> => {
    for (;;) {
      try {
        const r = await fetch(`https://api.telegram.org/bot${TELEGRAM_TOKEN()}/getUpdates?timeout=25&offset=${offset}`, { signal: AbortSignal.timeout(32_000) });
        const body = await r.json() as { ok?: boolean; result?: { update_id: number; message?: { text?: string; chat?: { id?: number } } }[] };
        for (const upd of body.result ?? []) {
          offset = upd.update_id + 1;
          const text = upd.message?.text ?? "";
          const chatId = upd.message?.chat?.id;
          const m = /^\/start(?:\s+([0-9A-Fa-f]{8}))?$/.exec(text.trim());
          if (!m?.[1] || chatId === undefined) continue;
          const pending = pendingCodes.get(m[1].toUpperCase());
          if (!pending || pending.expiresAt < Date.now()) {
            await telegramSend(String(chatId), "This verification code has expired. Generate a fresh one in the SnowMoon Omni Automations → Alerts panel.");
            continue;
          }
          pendingCodes.delete(m[1].toUpperCase());
          await saveSettings(pending.ownerWallet, { telegramChatId: String(chatId), telegramEnabled: true });
          await dbExec(`update notification_settings set telegram_linked_at = now() where owner_wallet = $1`, [pending.ownerWallet]).catch(() => 0);
          await telegramSend(String(chatId), "<b>SnowMoon Omni alerts linked.</b>\nYou will receive read-only receipts here when your automation rules execute on-chain. This bot never sends commands — it is notifications only.");
          deps.push("ok", `Telegram alerts linked for wallet ${pending.ownerWallet.slice(0, 8)}… via deep-link verification (read-only)`);
        }
      } catch { /* network hiccup — next iteration retries */ }
      await new Promise((r) => setTimeout(r, 2_000));
    }
  };
  void poll();
}

// ───────────────────────────── Email (outbound only) ─────────────────────────────

async function emailSend(to: string, subject: string, html: string, text: string): Promise<{ ok: boolean; error?: string }> {
  const key = RESEND_KEY();
  if (!key) return { ok: false, error: "RESEND_API_KEY is not configured on the backend" };
  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({ from: EMAIL_FROM(), to: [to], subject, html, text }),
    });
    const body = await r.json().catch(() => ({})) as { id?: string; message?: string };
    if (!r.ok) return { ok: false, error: body.message ?? `resend api ${r.status}` };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message.slice(0, 140) : String(e).slice(0, 140) };
  }
}

// ───────────────────────────── payload formatting ─────────────────────────────

const short = (a?: string) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "—");
const baseTx = (tx: string) => `${deps.basescanUrl}/tx/${tx}`;
const lasnaTx = (tx: string) => `${deps.reactscanUrl}/tx/${tx}`;
const uniTx = (tx: string) => `${deps.unichainscanUrl}/tx/${tx}`;

function splitSummary(rule: AutomationRule): string | null {
  if (!rule.splitLegs?.length) return null;
  return rule.splitLegs.map((leg) => {
    const who = leg.action === "RETAIN" ? "SnowMoon wallet" : (leg.ensName ?? short(leg.recipient));
    const how = leg.action === "RETAIN" ? "retained" : leg.action === "DIRECT_TRANSFER" ? "sent same-chain" : `bridged to ${leg.dst === "unichain-sepolia" ? "Unichain" : "Base"}`;
    return `${leg.percent}% ${how}${leg.action === "RETAIN" ? "" : ` → ${who}`}`;
  }).join(" · ");
}

function triggerSummary(rule: AutomationRule, amountText: string): string {
  const split = splitSummary(rule);
  if (split) return `USDC ≥ ${rule.thresholdAmount} on ${rule.sourceChain === "unichain-sepolia" ? "Unichain" : "Base"} → split ${amountText} USDC atomically: ${split}`;
  const dest = rule.ensName ? `${rule.ensName} (${short(rule.resolvedRecipient)})` : short(rule.resolvedRecipient);
  const chain = rule.actionType === "BRIDGE_AND_SEND" ? "Unichain Sepolia" : "Base Sepolia";
  const verb = rule.actionType === "BRIDGE_AND_SEND" ? "Bridged" : "Sent";
  return `Base Sepolia USDC ≥ ${rule.thresholdAmount} → ${verb} ${amountText} USDC to ${dest} on ${chain}`;
}

function round2(v: string): string {
  const x = Number(v);
  return Number.isFinite(x) ? String(Math.round(x * 100) / 100) : v;
}

function actionLines(p: AlertPayload): { bold: string; route: string; amount: string; recipient: string; split?: string } {
  const split = splitSummary(p.rule);
  if (split) {
    return {
      bold: `Split-routed ${p.amountText} USDC across ${p.rule.splitLegs!.length} legs`,
      route: `${p.rule.sourceChain === "unichain-sepolia" ? "Unichain Sepolia" : "Base Sepolia"} atomic treasury split`,
      amount: `${p.amountText} USDC`,
      recipient: `${p.rule.splitLegs!.length} routed destinations`,
      split,
    };
  }
  const dest = p.rule.ensName ? `${p.rule.ensName} (${p.rule.resolvedRecipient.slice(0, 6)}…${p.rule.resolvedRecipient.slice(-4)})` : short(p.rule.resolvedRecipient);
  const verb = p.rule.actionType === "BRIDGE_AND_SEND" ? "Bridged" : "Sent";
  const route = p.rule.actionType === "BRIDGE_AND_SEND" ? "Base Sepolia → Unichain Sepolia" : "Base Sepolia";
  return { bold: `${verb} ${p.amountText} USDC → ${p.rule.ensName ?? short(p.rule.resolvedRecipient)}`, route, amount: `${p.amountText} USDC`, recipient: dest };
}

function proofRow(links: AlertLinks): string {
  const parts: string[] = [];
  if (links.depositTx) parts.push(`<a href="${baseTx(links.depositTx)}">Deposit</a>`);
  if (links.lasnaReactTx) parts.push(`<a href="${lasnaTx(links.lasnaReactTx)}">Reactive</a>`);
  if (links.deliveryTx) parts.push(`<a href="${uniTx(links.deliveryTx)}">Delivery</a>`);
  if (links.settlementTx) parts.push(`<a href="${baseTx(links.settlementTx)}">Settlement</a>`);
  return parts.join(" · ");
}

export function telegramMessage(p: AlertPayload): string {
  const a = actionLines(p);
  const lines = [
    `<b>SnowMoon Receipt</b> · Task #${p.taskId}`,
    ``,
    `<b>${a.bold}</b>`,
    a.route,
    ``,
    `<b>Amount:</b> ${a.amount}`,
    `<b>Recipient${a.split ? "s" : ""}:</b> ${a.recipient}`,
  ];
  if (a.split) lines.push(`<b>Split legs:</b> ${a.split}`);
  if (p.latencySec !== undefined) lines.push(`<b>Settled in:</b> ${p.latencySec}s via Reactive Network`);
  lines.push(`<b>Trigger:</b> Base USDC balance reached ${round2(p.rule.thresholdAmount)} USDC`);
  if (p.aiRecovery) lines.push(`<b>Recovery:</b> Auto-resumed seamlessly`);
  const proof = proofRow(p.links);
  if (proof) lines.push(``, `<b>On-Chain Proof</b>`, proof);
  lines.push(``, `<i>RPC-verified · Read-only receipt</i>`);
  return lines.join("\n");
}

function emailHtml(p: AlertPayload): string {
  const link = (url: string, label: string) => `<a href="${url}" style="color:#2563eb;text-decoration:none">${label} ↗</a>`;
  const rows = [
    p.links.depositTx ? `<tr><td style="padding:4px 12px 4px 0;color:#64748b">Deposit trigger</td><td>${link(baseTx(p.links.depositTx), short(p.links.depositTx) + " · Base")}</td></tr>` : "",
    p.links.lasnaReactTx ? `<tr><td style="padding:4px 12px 4px 0;color:#64748b">Lasna react()</td><td>${link(lasnaTx(p.links.lasnaReactTx), short(p.links.lasnaReactTx) + " · Lasna")}</td></tr>` : "",
    p.links.deliveryTx ? `<tr><td style="padding:4px 12px 4px 0;color:#64748b">Delivery</td><td>${link(uniTx(p.links.deliveryTx), short(p.links.deliveryTx) + " · Unichain")}</td></tr>` : "",
    p.links.settlementTx ? `<tr><td style="padding:4px 12px 4px 0;color:#64748b">Settlement</td><td>${link(baseTx(p.links.settlementTx), short(p.links.settlementTx) + " · Base")}</td></tr>` : "",
  ].join("");
  return `<div style="font-family:ui-sans-serif,system-ui,sans-serif;max-width:560px;margin:0 auto;border:1px solid #e2e8f0;border-radius:14px;padding:22px 24px">
  <div style="font-size:16px;font-weight:700">SnowMoon Receipt · Task #${p.taskId}</div>
  <div style="margin-top:10px;font-size:13.5px;color:#0f172a"><b>Rule:</b> <code>${p.rule.id}</code></div>
  <div style="margin-top:6px;font-size:13.5px;color:#0f172a"><b>Trigger:</b> ${triggerSummary(p.rule, p.amountText)}</div>
  ${splitSummary(p.rule) ? `<div style="margin-top:6px;font-size:13px;color:#475569"><b>Split legs:</b> ${splitSummary(p.rule)}</div>` : ""}
  ${p.latencySec !== undefined ? `<div style="margin-top:6px;font-size:13px;color:#475569"><b>Reactive loop latency:</b> ${p.latencySec}s (real block timestamps)</div>` : ""}
  ${p.aiRecovery ? `<div style="margin-top:6px;font-size:13px;color:#475569"><b>AI Recovery:</b> ${p.aiRecovery}</div>` : ""}
  <table style="margin-top:14px;font-size:13px;border-collapse:collapse">${rows}</table>
  <div style="margin-top:16px;font-size:11.5px;color:#94a3b8">Read-only receipt from SnowMoon Omni — every hash above is RPC-verified on its exact chain. No action needed.</div>
</div>`;
}

function emailText(p: AlertPayload): string {
  return [
    `SnowMoon rule executed — task #${p.taskId}`,
    `Rule: ${p.rule.id}`,
    `Trigger: ${triggerSummary(p.rule, p.amountText)}`,
    p.latencySec !== undefined ? `Reactive loop latency: ${p.latencySec}s` : "",
    p.aiRecovery ? `AI Recovery: ${p.aiRecovery}` : "",
    p.links.depositTx ? `Deposit trigger: ${baseTx(p.links.depositTx)}` : "",
    p.links.lasnaReactTx ? `Lasna react(): ${lasnaTx(p.links.lasnaReactTx)}` : "",
    p.links.deliveryTx ? `Delivery: ${uniTx(p.links.deliveryTx)}` : "",
    p.links.settlementTx ? `Settlement: ${baseTx(p.links.settlementTx)}` : "",
  ].filter(Boolean).join("\n");
}

// ───────────────────────────── fan-out ─────────────────────────────

/** Fire-and-forget delivery of one structured payload to every enabled channel. Never throws. */
export async function deliverAlert(p: AlertPayload): Promise<{ telegram: string; email: string }> {
  const settings = await getSettings(p.rule.ownerWallet).catch(() => null);
  const result = { telegram: "skipped", email: "skipped" };
  if (!settings) return result;

  if (settings.telegramEnabled && settings.telegramChatId && p.rule.notifyTelegram !== false) {
    const r = await telegramSend(settings.telegramChatId, telegramMessage(p)).catch((e) => ({ ok: false, error: String(e).slice(0, 120) }));
    result.telegram = r.ok ? "sent" : "failed";
    await logDelivery(p.rule.ownerWallet, p.rule.id, p.taskId, "telegram", result.telegram, r.error);
    if (!r.ok) deps.push("warn", `Telegram alert for rule ${p.rule.id} failed (${r.error ?? "unknown"}) — rule execution unaffected`);
  }
  if (settings.emailEnabled && settings.emailAddress && p.rule.notifyEmail !== false) {
    const r = await emailSend(settings.emailAddress, `SnowMoon rule executed — task #${p.taskId}`, emailHtml(p), emailText(p))
      .catch((e) => ({ ok: false, error: String(e).slice(0, 120) }));
    result.email = r.ok ? "sent" : "failed";
    await logDelivery(p.rule.ownerWallet, p.rule.id, p.taskId, "email", result.email, r.error);
    if (!r.ok) deps.push("warn", `Email alert for rule ${p.rule.id} failed (${r.error ?? "unknown"}) — rule execution unaffected`);
  }
  return result;
}


export interface TaskAlertInfo {
  taskId: string;
  summary: string;
  latencySec?: number;
  links: AlertLinks;
}

function taskTelegramMessage(info: TaskAlertInfo): string {
  const lines = [
    `<b>SnowMoon Receipt</b> · Task #${info.taskId}`,
    ``,
    `<b>${info.summary}</b>`,
  ];
  if (info.latencySec !== undefined) lines.push(``, `<b>Settled in:</b> ${info.latencySec}s via Reactive Network`);
  const proof = proofRow(info.links);
  if (proof) lines.push(``, `<b>On-Chain Proof</b>`, proof);
  lines.push(``, `<i>RPC-verified · Read-only receipt</i>`);
  return lines.join("\n");
}

function taskEmailText(info: TaskAlertInfo): string {
  const rows = [
    `SnowMoon Receipt · Task #${info.taskId}`,
    ``,
    `Execution: ${info.summary}`,
  ];
  if (info.latencySec !== undefined) rows.push(`Reactive loop latency: ${info.latencySec}s`);
  rows.push(``, `RPC-verified proof:`);
  if (info.links.depositTx) rows.push(`Deposit trigger: ${baseTx(info.links.depositTx)}`);
  if (info.links.lasnaReactTx) rows.push(`Lasna react(): ${lasnaTx(info.links.lasnaReactTx)}`);
  if (info.links.deliveryTx) rows.push(`Delivery: ${uniTx(info.links.deliveryTx)}`);
  if (info.links.settlementTx) rows.push(`Settlement: ${baseTx(info.links.settlementTx)}`);
  rows.push(``, `Read-only receipt — no action needed.`);
  return rows.join("\n");
}

/** Unified post-settlement receipt for ANY completed task — automation rule, web chat, or MCP execution. */
export async function deliverTaskAlert(ownerWallet: string, info: TaskAlertInfo): Promise<{ telegram: string; email: string }> {
  const settings = await getSettings(ownerWallet).catch(() => null);
  const result = { telegram: "skipped", email: "skipped" };
  if (!settings) return result;
  if (settings.telegramEnabled && settings.telegramChatId) {
    const r = await telegramSend(settings.telegramChatId, taskTelegramMessage(info)).catch((e) => ({ ok: false, error: String(e).slice(0, 120) }));
    result.telegram = r.ok ? "sent" : "failed";
    await logDelivery(ownerWallet, null, info.taskId, "telegram", result.telegram, r.error);
    if (!r.ok) deps.push("warn", `Telegram receipt for task #${info.taskId} failed (${r.error ?? "unknown"}) — execution unaffected`);
  }
  if (settings.emailEnabled && settings.emailAddress) {
    const r = await emailSend(settings.emailAddress, `SnowMoon Receipt · Task #${info.taskId}`, `<pre style="font-family:ui-monospace,monospace;font-size:13px;white-space:pre-wrap">${taskEmailText(info)}</pre>`, taskEmailText(info))
      .catch((e) => ({ ok: false, error: String(e).slice(0, 120) }));
    result.email = r.ok ? "sent" : "failed";
    await logDelivery(ownerWallet, null, info.taskId, "email", result.email, r.error);
  }
  return result;
}

/** One-shot synthetic sample receipt for test tooling. */
export function sampleTaskAlert(taskId: string): TaskAlertInfo {
  return {
    taskId,
    summary: "Bridge 2 USDC · Base Sepolia → Unichain Sepolia (sample test receipt)",
    latencySec: 27,
    links: {},
  };
}

/** Test-alert endpoints: same formatting pipeline with the wallet's most recent rule or a sample shell. */
export async function sendTestTelegram(ownerWallet: string, sample: AlertPayload): Promise<{ ok: boolean; error?: string }> {
  const settings = await getSettings(ownerWallet);
  if (!settings.telegramChatId) return { ok: false, error: "link a Telegram chat first (deep-link or chat id)" };
  const r = await telegramSend(settings.telegramChatId, `${telegramMessage(sample).replace("\n\n", "\n<i>Sample receipt</i>\n\n")}`);
  await logDelivery(ownerWallet, sample.rule.id, sample.taskId, "telegram", r.ok ? "sent" : "failed", r.error);
  return r;
}

export async function sendTestEmail(ownerWallet: string, sample: AlertPayload): Promise<{ ok: boolean; error?: string }> {
  const settings = await getSettings(ownerWallet);
  if (!settings.emailAddress) return { ok: false, error: "save an email address first" };
  const r = await emailSend(settings.emailAddress, `SnowMoon test alert — task #${sample.taskId}`, emailHtml(sample), emailText(sample));
  await logDelivery(ownerWallet, sample.rule.id, sample.taskId, "email", r.ok ? "sent" : "failed", r.error);
  return r;
}
