"use client";

import { useEffect, useRef } from "react";
import { useAgentLogs, type TerminalLine } from "@/lib/hooks";
import { useNetwork } from "@/lib/network-provider";

const LEVEL_COLOR: Record<TerminalLine["level"], string> = {
  info: "var(--text-2)",
  ok: "var(--pos)",
  warn: "var(--amber)",
  alert: "var(--neg)",
  reactive: "#7dd3fc",
};

const time = (ts: number) => new Date(ts).toLocaleTimeString([], { hour12: false });

export function Terminal() {
  const { profile } = useNetwork();
  const { lines, online, clear } = useAgentLogs();
  const feed = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = feed.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines.length]);

  return (
    <section className="card terminal-card">
      <div className="terminal-titlebar">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <span className="flex flex-none gap-1.5" aria-hidden>
            <span className="terminal-light bg-[#ff5f56]" />
            <span className="terminal-light bg-[#ffbd2e]" />
            <span className="terminal-light bg-[#27c93f]" />
          </span>
          <span className="mono truncate font-semibold text-ink">snowmoon@omni — live-agent-stream</span>
        </div>
        <div className="flex flex-none items-center gap-2">
          {online === false ? (
            <span className="text-[11px] font-semibold text-neg">offline</span>
          ) : online ? (
            <span className="live-word">live</span>
          ) : null}
          <button className="btn btn-sm" onClick={clear} disabled={!lines.length}>Clear</button>
        </div>
      </div>
      <div ref={feed} className="trace-feed mono" role="log" aria-live="polite">
        {lines.map((l) => (
          <div key={l.seq} className="flex min-w-0 gap-2.5">
            <span className="flex-none text-muted-2">[{time(l.ts)}]</span>
            <span className="trace-line-text" style={{ color: LEVEL_COLOR[l.level] }}>{l.text}</span>
          </div>
        ))}
        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-ink">
          <span className="font-semibold text-pos">snowmoon@omni</span>
          <span className="text-muted-2">~ %</span>
          <span className="terminal-cursor" />
        </div>
        {online === false && (
          <div className="mt-2 text-muted">Cannot reach the agent at {profile.agentUrl}. Events resume when it is back.</div>
        )}
        {online && !lines.length && (
          <div className="mt-2 text-muted">Waiting for events. Create an audit to start the stream.</div>
        )}
      </div>
    </section>
  );
}
