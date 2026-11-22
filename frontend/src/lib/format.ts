import { formatUnits } from "viem";
import { USDC_DECIMALS } from "./config";

export const shortAddr = (a?: string) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "—");
export const shortHash = (h?: string) => (h ? `${h.slice(0, 10)}…${h.slice(-6)}` : "—");

export function formatUsdc(v?: bigint): string {
  if (v === undefined) return "—";
  return Number(formatUnits(v, USDC_DECIMALS)).toLocaleString("en-US", { maximumFractionDigits: 2 });
}

export function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
  return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
}

export function errorMessage(e: unknown): string {
  if (!e) return "";
  const err = e as { shortMessage?: string; message?: string; code?: number };
  const raw = `${err.shortMessage ?? ""} ${err.message ?? ""}`;
  if (err.code === 4001 || /user (rejected|denied)|rejected the request/i.test(raw)) return "You cancelled the request in your wallet.";
  if (/does not match the connection's chain|chain mismatch/i.test(raw)) return "Your wallet is on a different network. Approve the network switch in your wallet and try again.";
  return (err.shortMessage || err.message || String(e)).split("\n")[0] ?? "";
}
