import { AgentControl } from "@/components/AgentControl";
import { CreateAuditPanel } from "@/components/CreateAuditPanel";
import { Header } from "@/components/Header";
import { TaskBoard } from "@/components/TaskBoard";

const STEPS = [
  { n: "1", title: "Lock USDC", text: "The budget picks the NEAR AI model tier." },
  { n: "2", title: "Agent heartbeats", text: "The primary agent pings the escrow while it audits." },
  { n: "3", title: "Reactive failover", text: "A missed heartbeat reassigns the task to the backup." },
  { n: "4", title: "Approve or auto-release", text: "Unreviewed work pays out when the review window ends." },
];

export default function Page() {
  return (
    <>
      <Header />
      <main className="mx-auto max-w-[1520px] px-5 pb-16 pt-7 sm:px-7">
        <div className="mb-6">
          <h1 className="text-[26px] font-semibold tracking-tight text-ink">Audit Workforce Dashboard</h1>
          <p className="mt-1 max-w-2xl text-muted">
            AI security audits with USDC escrow on Base Sepolia. Reactive Network watches every heartbeat and takes over when an agent goes dark.
          </p>
        </div>
        <ol className="mb-6 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {STEPS.map((s) => (
            <li key={s.n} className="flow flex items-start gap-3 px-4 py-3">
              <span className="mono mt-0.5 flex h-6 w-6 flex-none items-center justify-center rounded-full border border-line-2 text-ink">{s.n}</span>
              <div>
                <div className="text-[13px] font-semibold text-ink">{s.title}</div>
                <div className="text-xs text-muted">{s.text}</div>
              </div>
            </li>
          ))}
        </ol>
        <div className="grid min-w-0 grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,460px)_minmax(0,1fr)]">
          <div className="min-w-0 space-y-5">
            <CreateAuditPanel />
            <AgentControl />
          </div>
          <TaskBoard />
        </div>
      </main>
    </>
  );
}
