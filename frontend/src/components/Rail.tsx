"use client";

import { useEffect, useRef, useState } from "react";
import { Icon } from "./Icons";
import { deleteChat, useChatList } from "@/lib/chats";
import { useAgentStatus } from "@/lib/hooks";
import { useNetwork } from "@/lib/network-provider";
import { useTheme } from "@/lib/theme";

export type View = "new" | "ledger" | "workforce" | "float";

const ITEMS: { id: View; label: string; icon: string }[] = [
  { id: "new", label: "New Task", icon: "plus" },
  { id: "ledger", label: "Tasks & Escrow Ledger", icon: "ledger" },
  { id: "workforce", label: "Workforce & Reactive Health", icon: "pulse" },
  { id: "float", label: "Float Pool", icon: "coins" },
];

export function Rail({
  view, onSelect, count, chatId, onOpenChat, terminalOpen, onToggleTerminal,
}: {
  view: View;
  onSelect: (v: View) => void;
  count?: number;
  chatId: string;
  onOpenChat: (id: string) => void;
  terminalOpen: boolean;
  onToggleTerminal: () => void;
}) {
  const { profile, setNetwork } = useNetwork();
  const { theme, toggle } = useTheme();
  const { data: agent } = useAgentStatus();
  const running = agent?.activeTasks?.length ?? 0;
  const chats = useChatList(profile.id);
  const [menu, setMenu] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menu) return;
    const onDoc = (e: MouseEvent) => { if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenu(false); };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setMenu(false);
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDoc); document.removeEventListener("keydown", onKey); };
  }, [menu]);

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

      <div className="rail-history" aria-label="Chat history">
        {chats.length > 0 && <div className="rail-history-h">Recent</div>}
        {chats.map((c) => (
          <div key={c.id} className={`rail-chat ${view === "new" && c.id === chatId ? "active" : ""}`}>
            <button type="button" className="rail-chat-open" title={c.title} onClick={() => onOpenChat(c.id)}>
              {c.title}
            </button>
            <button type="button" className="rail-chat-del" aria-label={`Delete chat ${c.title}`} title="Delete chat" onClick={() => deleteChat(profile.id, c.id)}>
              <Icon name="close" size={12} />
            </button>
          </div>
        ))}
      </div>

      <div className="rail-foot">
        <button className={`rail-item ${terminalOpen ? "active" : ""}`} title="Live terminal" aria-pressed={terminalOpen} onClick={onToggleTerminal}>
          <span className="rail-ico"><Icon name="terminal" size={18} /></span>
          <span className="rail-label">Live terminal</span>
          {running > 0 && <span className="rail-run">{running}</span>}
        </button>
        <div ref={menuRef}>
          <button className={`rail-item ${menu ? "active" : ""}`} title="Settings" aria-expanded={menu} onClick={() => setMenu((m) => !m)}>
            <span className="rail-ico"><Icon name="gear" size={18} /></span>
            <span className="rail-label">Settings · {profile.id === "mainnet" ? "Mainnet" : "Testnet"}</span>
          </button>
          {menu && (
            <div className="rail-menu" role="menu">
              <div className="rail-menu-row">
                <span>Network</span>
                <span className="rail-seg">
                  {(["mainnet", "testnet"] as const).map((n) => (
                    <button key={n} type="button" className={profile.id === n ? "on" : ""} aria-pressed={profile.id === n} onClick={() => setNetwork(n)}>
                      {n === "mainnet" ? "Mainnet" : "Testnet"}
                    </button>
                  ))}
                </span>
              </div>
              <div className="rail-menu-sub">{profile.baseLabel} · {profile.reactiveLabel}</div>
              <div className="rail-menu-row">
                <span>Theme</span>
                <span className="rail-seg">
                  {(["dark", "light"] as const).map((t) => (
                    <button key={t} type="button" className={theme === t ? "on" : ""} aria-pressed={theme === t} onClick={() => theme !== t && toggle()}>
                      {t === "dark" ? "Dark" : "Light"}
                    </button>
                  ))}
                </span>
              </div>
            </div>
          )}
        </div>
      </div>
    </nav>
  );
}
