"use client";

import { useState } from "react";
import { AgentControl } from "@/components/AgentControl";
import { AuditsLedger } from "@/components/AuditsLedger";
import { Header } from "@/components/Header";
import { FloatView } from "@/components/FloatView";
import { ProofLedgerView } from "@/components/ProofLedgerView";
import { Rail, type View } from "@/components/Rail";
import { ReactiveStatus } from "@/components/ReactiveStatus";
import { TerminalDrawer } from "@/components/TerminalDrawer";
import { Workspace } from "@/components/Workspace";
import { useTasks } from "@/lib/hooks";

const TITLES: Record<Exclude<View, "new">, { title: string; sub: string }> = {
  ledger: { title: "Tasks & Escrow Ledger", sub: "Every on-chain task: active worker, failover, USDC, state, deliverable and 3-Tx proof." },
  float: { title: "Float Pool", sub: "Working capital for agents: Reactive-approved advances against escrowed budgets, repaid to the pool first at settlement." },
  workforce: { title: "Workforce & Reactive Health", sub: "Worker wallets, kill switch, contract addresses and gas reserves for the Reactive failover loop." },
};

export default function Page() {
  const [view, setView] = useState<View>("new");
  const [drawer, setDrawer] = useState(false);
  const [wide, setWide] = useState(false);
  const [focusId, setFocusId] = useState<bigint | null>(null);
  const [resetKey, setResetKey] = useState(0);
  const { data } = useTasks();
  const openTask = (id: bigint) => { setFocusId(id); setDrawer(true); };

  return (
    <div className={`shell ${drawer ? "with-drawer" : ""} ${drawer && wide ? "drawer-wide" : ""}`}>
      <Rail
        view={view}
        count={data?.count}
        onSelect={(v) => {
          if (v === "new" && view === "new") setResetKey((k) => k + 1);
          setView(v);
        }}
      />
      <div className="shell-main">
        <Header terminalOpen={drawer} onToggleTerminal={() => setDrawer((d) => !d)} />
        <main className="min-w-0">
          <div className={view === "new" ? "" : "hidden"}>
            <Workspace key={resetKey} onTaskCreated={openTask} onOpenTask={openTask} />
          </div>
          {view !== "new" && (
            <div className="mx-auto max-w-[1280px] px-5 pb-16 pt-6 sm:px-7">
              <div className="mb-5">
                <h1 className="text-[24px] font-semibold tracking-tight text-ink">{TITLES[view].title}</h1>
                <p className="mt-1 text-muted">{TITLES[view].sub}</p>
              </div>
              {view === "ledger" && (
                <div className="space-y-5">
                  <AuditsLedger onOpenLive={openTask} />
                  <ProofLedgerView />
                </div>
              )}
              {view === "float" && <FloatView />}
              {view === "workforce" && (
                <div className="grid min-w-0 grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
                  <AgentControl />
                  <ReactiveStatus />
                </div>
              )}
            </div>
          )}
        </main>
      </div>
      <TerminalDrawer open={drawer} wide={wide} onClose={() => setDrawer(false)} onToggleWide={() => setWide((w) => !w)} focusId={focusId} onFocus={setFocusId} />
    </div>
  );
}
