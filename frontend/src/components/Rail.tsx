"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./Icons";
import { deleteChat, pinChat, useChatList, type ChatSummary } from "@/lib/chats";
import { useAgentStatus } from "@/lib/hooks";
import { useNetwork } from "@/lib/network-provider";
import { useTheme } from "@/lib/theme";

export type View = "new" | "ledger" | "automations" | "workforce" | "float";

const ITEMS: { id: View; label: string; icon: string }[] = [
  { id: "new", label: "New Task", icon: "plus" },
  { id: "ledger", label: "Tasks & Escrow Ledger", icon: "ledger" },
  { id: "automations", label: "Automations", icon: "pulse" },
  { id: "workforce", label: "Workforce & Reactive Health", icon: "pulse" },
  { id: "float", label: "Float Pool", icon: "coins" },
];

export function Rail({
  view, onSelect, count, chatId, onOpenChat, onChatDeleted, terminalOpen, onToggleTerminal,
}: {
  view: View;
  onSelect: (v: View) => void;
  count?: number;
  chatId: string;
  onOpenChat: (id: string) => void;
  onChatDeleted: (id: string) => void;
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
  const [chatMenu, setChatMenu] = useState<{ chat: ChatSummary; x: number; y: number } | null>(null);
  const [confirm, setConfirm] = useState<ChatSummary | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const chatMenuRef = useRef<HTMLDivElement>(null);
  const pinned = chats.filter((c) => c.pinned);
  const recent = chats.filter((c) => !c.pinned);

  useEffect(() => {
    if (!chatMenu && !confirm) return;
    const onDoc = (e: MouseEvent) => {
      if (chatMenu && chatMenuRef.current && !chatMenuRef.current.contains(e.target as Node)) setChatMenu(null);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { setChatMenu(null); setConfirm(null); } };
    const onScroll = () => setChatMenu(null);
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", onScroll);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onScroll);
    };
  }, [chatMenu, confirm]);

  const openChatMenu = (c: ChatSummary, el: HTMLElement) => {
    if (chatMenu?.chat.id === c.id) { setChatMenu(null); return; }
    const r = el.getBoundingClientRect();
    setChatMenu({ chat: c, x: r.right - 150, y: Math.min(r.bottom + 4, window.innerHeight - 100) });
  };
  const removeChat = (c: ChatSummary) => {
    try {
      deleteChat(profile.id, c.id);
    } catch {
      setDeleteError("Could not delete this chat. Browser storage is unavailable.");
      return;
    }
    setDeleteError(null);
    setConfirm(null);
    onChatDeleted(c.id);
  };
  const row = (c: ChatSummary) => (
    <div key={c.id} className={`rail-chat ${view === "new" && c.id === chatId ? "active" : ""}`}>
      <button type="button" className="rail-chat-open" title={c.title} onClick={() => onOpenChat(c.id)}>
        {c.title}
      </button>
      {c.pinned && chatMenu?.chat.id !== c.id && <span className="rail-chat-pin" aria-label="Pinned"><Icon name="pin" size={12} /></span>}
      <button
        type="button"
        className={`rail-chat-more ${chatMenu?.chat.id === c.id ? "is-open" : ""}`}
        aria-label={`Options for ${c.title}`}
        aria-haspopup="menu"
        aria-expanded={chatMenu?.chat.id === c.id}
        title="Options"
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => openChatMenu(c, e.currentTarget)}
      >
        <Icon name="more" size={16} />
      </button>
    </div>
  );

  useEffect(() => {
    if (!menu) return;
    const onDoc = (e: MouseEvent) => { if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenu(false); };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setMenu(false);
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDoc); document.removeEventListener("keydown", onKey); };
  }, [menu]);

  return (
    <nav className={`rail ${chatMenu || confirm ? "is-held" : ""}`} aria-label="Primary navigation">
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

      <div className="rail-history" aria-label="Chat history" onScroll={() => setChatMenu(null)}>
        {pinned.length > 0 && <div className="rail-history-h">Pinned</div>}
        {pinned.map(row)}
        {recent.length > 0 && <div className={`rail-history-h ${pinned.length ? "mt-2" : ""}`}>Recent</div>}
        {recent.map(row)}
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
      {chatMenu && createPortal(
        <div ref={chatMenuRef} className="chat-menu" role="menu" style={{ left: chatMenu.x, top: chatMenu.y }}>
          <button type="button" role="menuitem" onClick={() => { pinChat(profile.id, chatMenu.chat.id, !chatMenu.chat.pinned); setChatMenu(null); }}>
            <Icon name="pin" size={15} /> {chatMenu.chat.pinned ? "Unpin" : "Pin"}
          </button>
          <button type="button" role="menuitem" className="is-neg" onClick={() => { setConfirm(chatMenu.chat); setChatMenu(null); }}>
            <Icon name="trash" size={15} /> Delete
          </button>
        </div>,
        document.body,
      )}
      {confirm && createPortal(
        <div className="chat-confirm-bg" onMouseDown={(e) => { if (e.target === e.currentTarget) setConfirm(null); }}>
          <div className="chat-confirm" role="alertdialog" aria-modal="true" aria-labelledby="chat-del-h" aria-describedby="chat-del-p">
            <h3 id="chat-del-h">Delete chat?</h3>
            <p id="chat-del-p">
              This deletes <b className="text-ink">{confirm.title}</b> and all its messages, task cards and cached activity from this device. It can&apos;t be undone.
              Tasks already locked on-chain keep running and stay in the Tasks &amp; Escrow Ledger.
            </p>
            {deleteError && <p className="mt-2 text-xs text-neg">{deleteError}</p>}
            <div className="chat-confirm-row">
              <button type="button" className="btn btn-sm" autoFocus onClick={() => setConfirm(null)}>Cancel</button>
              <button type="button" className="btn btn-sm btn-danger" onClick={() => removeChat(confirm)}>Delete</button>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </nav>
  );
}
