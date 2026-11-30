"use client";

import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AgentControl } from "@/components/AgentControl";
import { AuditsLedger } from "@/components/AuditsLedger";
import { Automations } from "@/components/Automations";
import { Header } from "@/components/Header";
import { FloatView } from "@/components/FloatView";
import { Rail, type View } from "@/components/Rail";
import { ReactiveStatus } from "@/components/ReactiveStatus";
import { TerminalDrawer } from "@/components/TerminalDrawer";
import { Workspace } from "@/components/Workspace";
import { useTasks } from "@/lib/hooks";
import { newChatId } from "@/lib/chats";
import { useNetwork } from "@/lib/network-provider";

const TITLES: Record<Exclude<View, "new">, { title: string; sub: string }> = {
  automations: { title: "Automations", sub: "Set it and forget it, persistent rules the Reactive Network fires autonomously." },
  ledger: { title: "Tasks & Escrow Ledger", sub: "Every on-chain task: active worker, failover, USDC, state, deliverable and 3-Tx proof." },
  float: { title: "Float Pool", sub: "Working capital for agents: Reactive-approved advances against escrowed budgets, repaid to the pool first at settlement." },
  workforce: { title: "Workforce & Reactive Health", sub: "Worker wallets, kill switch, contract addresses and gas reserves for the Reactive failover loop." },
};

export default function Page() {
  const [view, setView] = useState<View>("new");
  const [drawer, setDrawer] = useState(false);
  const [wide, setWide] = useState(false);
  const [focusId, setFocusId] = useState<bigint | null>(null);
  const [chat, setChat] = useState<{ net: string; id: string } | null>(null);
  const restoredProfile = useRef<string | null>(null);
  const { profile } = useNetwork();
  const chatId = chat?.net === profile.id ? chat.id : null;
  const setChatId = (id: string) => setChat({ net: profile.id, id });
  const queryClient = useQueryClient();
  const { data } = useTasks();
  useEffect(() => {
    const el = document.querySelector<HTMLElement>(".topbar");
    if (!el) return;
    const apply = () => document.documentElement.style.setProperty("--topbar-h", `${el.getBoundingClientRect().height}px`);
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const openTask = (id: bigint) => {
    window.localStorage.setItem(`snowmoon:pinned:${profile.id}`, id.toString());
    setFocusId(id);
    setDrawer(true);
  };
  useEffect(() => {
    const onOpen = (e: Event) => {
      const id = (e as CustomEvent<{ taskId?: string }>).detail?.taskId;
      if (id && /^\d+$/.test(id)) openTask(BigInt(id));
    };
    window.addEventListener("snowmoon:open-task", onOpen);
    return () => window.removeEventListener("snowmoon:open-task", onOpen);
  });

  useEffect(() => {
    setView("new");
    setDrawer(false);
    setWide(false);
    setFocusId(null);
    setChat({ net: profile.id, id: window.localStorage.getItem(`snowmoon:activeChat:${profile.id}`) || newChatId() });
    queryClient.clear();
  }, [profile.id, queryClient]);

  useEffect(() => {
    if (chatId) window.localStorage.setItem(`snowmoon:activeChat:${profile.id}`, chatId);
  }, [chatId, profile.id]);

  useEffect(() => {
    const onGoto = () => setView("new");
    window.addEventListener("snowmoon:goto-chat", onGoto);
    return () => window.removeEventListener("snowmoon:goto-chat", onGoto);
  }, []);

  useEffect(() => {
    const saved = window.localStorage.getItem(`snowmoon:pinned:${profile.id}`);
    if (!data || restoredProfile.current === profile.id) return;
    restoredProfile.current = profile.id;
    if (!saved || !/^\d+$/.test(saved)) return;
    const task = data.tasks.find((item) => item.id === BigInt(saved));
    if (task && task.status <= 3) {
      setFocusId(task.id);
      setDrawer(true);
    }
  }, [data, profile.id]);

  return (
    <div className={`shell ${drawer ? "with-drawer" : ""} ${drawer && wide ? "drawer-wide" : ""}`}>
      <Rail
        view={view}
        count={data?.count}
        chatId={chatId ?? ""}
        terminalOpen={drawer}
        onToggleTerminal={() => setDrawer((d) => !d)}
        onOpenChat={(id) => { setChatId(id); setView("new"); }}
        onChatDeleted={(id) => {
          if (id === chatId) {
            setDrawer(false);
            setWide(false);
            setFocusId(null);
            setView("new");
            window.localStorage.removeItem(`snowmoon:pinned:${profile.id}`);
            setChatId(newChatId());
          }
        }}
        onSelect={(v) => {
          if (v === "new") setChatId(newChatId());
          setView(v);
        }}
      />
      <div className="shell-main">
        <Header />
        <main className="min-w-0">
          <div className={view === "new" ? "" : "hidden"}>
            {chatId && <Workspace key={`${profile.id}-${chatId}`} chatId={chatId} onTaskCreated={openTask} onOpenTask={openTask} onExecuted={() => setDrawer(true)} onNewTask={() => setChatId(newChatId())} />}
          </div>
          {view !== "new" && (
            <div key={profile.id} className={view === "automations" ? "w-full px-5 pb-4 pt-5 sm:px-6" : "mx-auto max-w-[1280px] px-5 pb-16 pt-6 sm:px-7"}>
              {view !== "automations" && (
                <div className="mb-5">
                  <h1 className="text-[24px] font-semibold tracking-tight text-ink">{TITLES[view].title}</h1>
                  <p className="mt-1 text-muted">{TITLES[view].sub}</p>
                </div>
              )}
              {view === "ledger" && (
                <div className="space-y-5">
                  <AuditsLedger key={profile.id} onOpenLive={openTask} />
                </div>
              )}
              {view === "automations" && <Automations key={profile.id} />}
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
      <TerminalDrawer key={profile.id} open={drawer} wide={wide} onClose={() => setDrawer(false)} onToggleWide={() => setWide((w) => !w)} focusId={focusId} onFocus={setFocusId} />
    </div>
  );
}
