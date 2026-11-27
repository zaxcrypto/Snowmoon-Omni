"use client";

import { useEffect, useState } from "react";

export interface ChatSummary { id: string; title: string; updatedAt: number; pinned?: boolean }
interface StoredChat<T> extends ChatSummary { thread: T[] }

const MAX_CHATS = 25;
const EVENT = "snowmoon:chats";
const key = (network: string) => `snowmoon:chats:${network}`;

const replacer = (_k: string, v: unknown) => (typeof v === "bigint" ? { $bigint: v.toString() } : v);
const reviver = (_k: string, v: unknown) =>
  v && typeof v === "object" && "$bigint" in (v as Record<string, unknown>) ? BigInt((v as { $bigint: string }).$bigint) : v;

function readAll<T>(network: string): StoredChat<T>[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(key(network));
    return raw ? (JSON.parse(raw, reviver) as StoredChat<T>[]) : [];
  } catch {
    return [];
  }
}

function writeAll<T>(network: string, chats: StoredChat<T>[]) {
  const sorted = chats.sort((a, b) => b.updatedAt - a.updatedAt);
  let list = [...sorted.filter((c) => c.pinned), ...sorted.filter((c) => !c.pinned).slice(0, MAX_CHATS)];
  // Drop the oldest chats until the list fits in localStorage. Must still write when empty:
  // deleting the final chat must persist an empty list, not leave the old value behind.
  for (;;) {
    try {
      window.localStorage.setItem(key(network), JSON.stringify(list, replacer));
      break;
    } catch {
      if (!list.length) break;
      list = list.slice(0, -1);
    }
  }
  window.dispatchEvent(new Event(EVENT));
}

export const newChatId = () => `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

const tombstoneKey = (network: string) => `snowmoon:chats:deleted:${network}`;

function readTombstones(network: string): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(tombstoneKey(network));
    return raw ? (JSON.parse(raw) as string[]) : [];
  } catch {
    return [];
  }
}

function addTombstone(network: string, id: string) {
  try {
    const list = [id, ...readTombstones(network).filter((t) => t !== id)].slice(0, 100);
    window.localStorage.setItem(tombstoneKey(network), JSON.stringify(list));
  } catch { /* storage unavailable */ }
}

export function isChatDeleted(network: string, id: string): boolean {
  return readTombstones(network).includes(id);
}

export function loadChat<T>(network: string, id: string): T[] {
  return readAll<T>(network).find((c) => c.id === id)?.thread ?? [];
}

export function saveChat<T>(network: string, id: string, title: string, thread: T[]) {
  if (!thread.length) return;
  if (isChatDeleted(network, id)) return;
  const all = readAll<T>(network);
  const pinned = all.find((c) => c.id === id)?.pinned;
  const rest = all.filter((c) => c.id !== id);
  writeAll(network, [{ id, title: title.slice(0, 80) || "New chat", updatedAt: Date.now(), pinned, thread }, ...rest]);
}

export function pinChat(network: string, id: string, pinned: boolean) {
  writeAll(network, readAll(network).map((c) => (c.id === id ? { ...c, pinned } : c)));
}

/** Removes the chat and everything cached for it on this device: messages, task activity logs and pointers. */
export function deleteChat(network: string, id: string) {
  addTombstone(network, id);
  const all = readAll<{ role?: string; taskId?: unknown }>(network);
  const chat = all.find((c) => c.id === id);
  const taskIds = (chat?.thread ?? []).filter((m) => m.role === "task" && m.taskId != null).map((m) => String(m.taskId));
  const stillUsed = new Set(all.filter((c) => c.id !== id).flatMap((c) => c.thread.filter((m) => m.role === "task").map((m) => String(m.taskId))));
  try {
    for (const t of taskIds) {
      if (stillUsed.has(t)) continue;
      window.localStorage.removeItem(`snowmoon:activity:${network}:${t}`);
      if (window.localStorage.getItem(`snowmoon:pinned:${network}`) === t) window.localStorage.removeItem(`snowmoon:pinned:${network}`);
    }
    if (window.localStorage.getItem(`snowmoon:activeChat:${network}`) === id) window.localStorage.removeItem(`snowmoon:activeChat:${network}`);
  } catch { /* storage unavailable */ }
  writeAll(network, all.filter((c) => c.id !== id));
}

export function useChatList(network: string): ChatSummary[] {
  const [list, setList] = useState<ChatSummary[]>([]);
  useEffect(() => {
    const load = () => setList(readAll(network).map(({ id, title, updatedAt, pinned }) => ({ id, title, updatedAt, pinned })));
    load();
    window.addEventListener(EVENT, load);
    window.addEventListener("storage", load);
    return () => { window.removeEventListener(EVENT, load); window.removeEventListener("storage", load); };
  }, [network]);
  return list;
}
