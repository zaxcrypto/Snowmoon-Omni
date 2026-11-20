"use client";

import { formatUsdc, shortAddr } from "@/lib/format";
import { useFloat } from "@/lib/hooks";
import { useNetwork } from "@/lib/network-provider";
import { TxLink } from "./TaskBoard";

const pct = (bps: number) => `${(bps / 100).toFixed(bps % 100 ? 1 : 0)}%`;
const usd = (v?: string) => (v ? `${formatUsdc(BigInt(v))}` : "–");
const STATUS = { open: ["Open", "text-ink"], repaid: ["Repaid", "text-pos"], written_off: ["Written off", "text-neg"] } as const;

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="float-stat">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {sub && <div className="mt-1 text-[11px] text-muted-2">{sub}</div>}
    </div>
  );
}

export function FloatView() {
  const { profile } = useNetwork();
  const { data, isError, isLoading } = useFloat();
  const pool = data?.pool ?? profile.floatPoolAddress;
  const assets = data ? BigInt(data.totalAssets) : 0n;
  const out = data ? BigInt(data.totalOutstanding) : 0n;
  const util = assets ? Number((out * 10_000n) / assets) : 0;
  const role = (a: string) => data?.agents.find((x) => x.address.toLowerCase() === a.toLowerCase())?.role ?? "agent";

  if (!data) {
    return <section className="card text-muted">{isError ? "Float data unavailable: agent unreachable." : isLoading ? "Loading pool state…" : "No data."}</section>;
  }
  return (
    <div className="space-y-5">
      <div className="float-stats">
        <Stat label="Pool TVL (USDC)" value={usd(data.totalAssets)} sub={`${data.deposits.length} LP deposit${data.deposits.length === 1 ? "" : "s"}`} />
        <Stat label="Idle liquidity" value={usd(data.idle)} sub={`max advance ${usd(data.maxAdvance)} USDC`} />
        <Stat label="Absolute exposure cap" value={`${usd(data.maxTotalExposure)} USDC`} />
        <Stat label="Outstanding advances" value={usd(data.totalOutstanding)} sub={`utilization ${pct(util)} · cap 80%`} />
        <Stat label="First-loss reserve" value={usd(data.reserve)} sub={`written off ${usd(data.totalWrittenOff)} USDC`} />
      </div>

      <div className="text-sm text-muted-2">
        Circuit breaker: <span className={data.circuitBreakerTripped ? "text-neg" : "text-pos"}>{data.circuitBreakerTripped ? "Tripped" : "Armed"}</span>
        <span className="mx-2">·</span>
        Advances: <span className={data.paused ? "text-neg" : "text-muted"}>{data.paused ? "Paused" : "Active"}</span>
        <span className="mx-2">·</span>
        Caps: max advance {usd(data.maxAdvance)} USDC / max exposure {usd(data.maxTotalExposure)} USDC
      </div>

      <section className="card !px-0 !pb-2">
        <div className="card-head px-6">
          <h2 className="card-title">Credit curve</h2>
          <span className="text-xs text-muted-2">rate = clamp(50% + 5% × accepted − 15% × written off, 30%, 85%) · 2% fee · 20% of fee to reserve</span>
        </div>
        <div className="table-wrap">
          <table className="ledger">
            <thead><tr><th>Agent</th><th>Wallet</th><th>Advance rate</th><th>Accepted</th><th>Written off</th></tr></thead>
            <tbody>
              {data.agents.map((a) => (
                <tr key={a.address}>
                  <td className="text-ink-2">{a.role === "primary" ? "Primary agent" : "Backup agent"}</td>
                  <td><a className="mono underline decoration-line-2 underline-offset-4" href={`${profile.basescanUrl}/address/${a.address}`} target="_blank" rel="noreferrer">{shortAddr(a.address)}</a></td>
                  <td className="text-ink">{pct(a.rateBps)}</td>
                  <td>{a.accepted}</td>
                  <td className={a.writtenOff ? "text-neg" : ""}>{a.writtenOff}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="card !px-0 !pb-2">
        <div className="card-head px-6">
          <h2 className="card-title">Advances</h2>
          <span className="text-xs text-muted-2">Issued by the Reactive escalation callback · repaid first inside the settlement tx</span>
        </div>
        <div className="table-wrap">
          <table className="ledger">
            <thead><tr><th>Task</th><th>Agent</th><th>Principal</th><th>Fee</th><th>Rate</th><th>State</th><th>Advance Tx</th><th>Settlement Tx</th></tr></thead>
            <tbody>
              {data.advances.length ? data.advances.map((a) => (
                <tr key={a.taskId}>
                  <td className="text-ink">#{a.taskId}</td>
                  <td className="text-ink-2">{role(a.agent)} <span className="mono text-muted-2">{shortAddr(a.agent)}</span></td>
                  <td>{usd(a.principal)} USDC</td>
                  <td>{usd(a.fee)}</td>
                  <td>{pct(a.rateBps)}</td>
                  <td className={STATUS[a.status][1]}>{STATUS[a.status][0]}</td>
                  <td><TxLink hash={a.issuedTx} base={profile.basescanUrl} /></td>
                  <td>{a.closedTx ? <TxLink hash={a.closedTx} base={profile.basescanUrl} /> : <span className="text-muted-2">–</span>}</td>
                </tr>
              )) : <tr><td colSpan={8} className="empty-row">No advances yet. Escalate a task from the terminal drawer to draw one.</td></tr>}
            </tbody>
          </table>
        </div>
      </section>

      <section className="card !px-0 !pb-2">
        <div className="card-head px-6">
          <h2 className="card-title">Rate history</h2>
          <span className="text-xs text-muted-2">RateChanged events on {profile.baseLabel}</span>
        </div>
        <div className="table-wrap">
          <table className="ledger">
            <thead><tr><th>Block</th><th>Agent</th><th>New rate</th><th>Tx</th></tr></thead>
            <tbody>
              {data.rateHistory.length ? [...data.rateHistory].reverse().map((r) => (
                <tr key={r.tx + r.agent}>
                  <td className="mono">{r.block}</td>
                  <td className="text-ink-2">{role(r.agent)} <span className="mono text-muted-2">{shortAddr(r.agent)}</span></td>
                  <td className="text-ink">{pct(r.bps)}</td>
                  <td><TxLink hash={r.tx} base={profile.basescanUrl} /></td>
                </tr>
              )) : <tr><td colSpan={4} className="empty-row">The rate moves when an advance is repaid or written off.</td></tr>}
            </tbody>
          </table>
        </div>
      </section>

      <p className="text-xs text-muted-2">
        {profile.label} · {profile.baseLabel} · {profile.canMint ? "MockUSDC" : "USDC"} (EIP-3009) · pool{" "}
        {pool && <a className="mono underline underline-offset-4" href={`${profile.basescanUrl}/address/${pool}`} target="_blank" rel="noreferrer">{pool}</a>}
        {data.specialist && <> · x402 specialist <a className="mono underline underline-offset-4" href={`${profile.basescanUrl}/address/${data.specialist}`} target="_blank" rel="noreferrer">{shortAddr(data.specialist)}</a></>}
      </p>
    </div>
  );
}
