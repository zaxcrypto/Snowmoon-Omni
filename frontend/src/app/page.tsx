"use client";

import { useState, type ReactNode } from "react";
import { AgentControl } from "@/components/AgentControl";
import { AuditsLedger } from "@/components/AuditsLedger";
import { CreateAuditPanel } from "@/components/CreateAuditPanel";
import { Header } from "@/components/Header";
import { ProofLedgerView } from "@/components/ProofLedgerView";
import { ReactiveStatus } from "@/components/ReactiveStatus";
import { Terminal } from "@/components/Terminal";
import { ThemeToggle } from "@/components/ThemeToggle";
import { WorkforceStrip } from "@/components/WorkforceStrip";
import { useTasks } from "@/lib/hooks";

type View = "audits" | "workforce" | "proof";

const VIEWS: { id: View; label: string; sub: string; icon: ReactNode }[] = [
  {
    id: "audits", label: "Audits", sub: "Fund an AI security audit, watch the agents work live, and settle in USDC.",
    icon: <><rect x="3" y="7" width="18" height="13" rx="3" /><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /></>,
  },
  {
    id: "workforce", label: "Workforce & Failover", sub: "Primary and backup AI workers, kill switch, and the Reactive Network watchdog.",
    icon: <><circle cx="9" cy="8" r="3.5" /><path d="M3 19a6 6 0 0 1 12 0" /><circle cx="17" cy="9" r="2.5" /><path d="M16 19a4.5 4.5 0 0 1 5-4.4" /></>,
  },
  {
    id: "proof", label: "Proof Ledger", sub: "Every Origin Tx → Reactive Tx → Callback Tx loop, linked to BaseScan and ReactScan.",
    icon: <path d="M12 3l7 3v6c0 4.5-3 7.8-7 9-4-1.2-7-4.5-7-9V6l7-3z" />,
  },
];

function NetPill({ label }: { label: string }) {
  return <div className="text-xs font-medium text-ink-2">{label}</div>;
}

export default function Page() {
  const [view, setView] = useState<View>("audits");
  const { data } = useTasks();
  const current = VIEWS.find((v) => v.id === view)!;

  return (
    <>
      <Header />
      <div className="app-shell">
        <aside className="sidebar">
          <nav aria-label="Primary navigation">
            {VIEWS.map((v) => (
              <button key={v.id} className={`nav-link ${view === v.id ? "active" : ""}`} aria-current={view === v.id ? "page" : undefined} onClick={() => setView(v.id)}>
                <span className="flex min-w-0 items-center gap-2.5">
                  <svg className="nav-ico" viewBox="0 0 24 24" aria-hidden>{v.icon}</svg>
                  <span className="truncate">{v.label}</span>
                </span>
                {v.id === "audits" && data && <span className="nav-count">{data.count}</span>}
              </button>
            ))}
          </nav>
          <div className="sidebar-foot">
            <NetPill label="Base Sepolia · 84532" />
            <NetPill label="Reactive Lasna · 5318007" />
            <ThemeToggle />
          </div>
        </aside>

        <main className="min-w-0 px-5 pb-16 pt-6 sm:px-7">
          <div className="mb-5">
            <h1 className="text-[24px] font-semibold tracking-tight text-ink">{current.label}</h1>
            <p className="mt-1 text-muted">{current.sub}</p>
          </div>

          {view === "audits" && (
            <div className="space-y-5">
              <div className="grid min-w-0 grid-cols-1 items-start gap-5 xl:grid-cols-2">
                <div className="min-w-0"><CreateAuditPanel /></div>
                <div className="min-w-0 space-y-5">
                  <Terminal />
                  <WorkforceStrip />
                </div>
              </div>
              <AuditsLedger />
            </div>
          )}

          {view === "workforce" && (
            <div className="grid min-w-0 grid-cols-1 items-start gap-5 xl:grid-cols-2">
              <div className="min-w-0 space-y-5">
                <AgentControl />
                <ReactiveStatus />
              </div>
              <div className="min-w-0"><Terminal /></div>
            </div>
          )}

          {view === "proof" && <ProofLedgerView />}
        </main>
      </div>
    </>
  );
}
