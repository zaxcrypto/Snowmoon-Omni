"use client";

import { Icon } from "./Icons";
import { ThemeToggle } from "./ThemeToggle";
import { REACTIVE_LABEL } from "@/lib/config";

export type View = "new" | "ledger" | "workforce" | "float";

const ITEMS: { id: View; label: string; icon: string }[] = [
  { id: "new", label: "New Task", icon: "plus" },
  { id: "ledger", label: "Tasks & Escrow Ledger", icon: "ledger" },
  { id: "workforce", label: "Workforce & Reactive Health", icon: "pulse" },
  { id: "float", label: "Float Pool", icon: "coins" },
];

export function Rail({ view, onSelect, count }: { view: View; onSelect: (v: View) => void; count?: number }) {
  return (
    <nav className="rail" aria-label="Primary navigation">
      <div className="rail-logo" aria-hidden>
        <Icon name="moon" size={18} />
        <span className="rail-label font-semibold tracking-tight">SnowMoon Omni</span>
      </div>
      {ITEMS.map((it) => (
        <button
          key={it.id}
          className={`rail-item ${view === it.id ? "active" : ""} ${it.id === "new" ? "rail-new" : ""}`}
          aria-current={view === it.id ? "page" : undefined}
          title={it.label}
          onClick={() => onSelect(it.id)}
        >
          <span className="rail-ico"><Icon name={it.icon} size={18} /></span>
          <span className="rail-label">{it.label}</span>
          {it.id === "ledger" && !!count && <span className="rail-count">{count}</span>}
        </button>
      ))}
      <div className="rail-foot">
        <div className="rail-label rail-net">{REACTIVE_LABEL}</div>
        <ThemeToggle />
      </div>
    </nav>
  );
}
