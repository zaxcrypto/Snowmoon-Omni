"use client";

import { useEffect, useState } from "react";

export interface ChatSummary { id: string; title: string; updatedAt: number }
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
  let list = chats.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_CHATS);
  // Drop the oldest chats until the list fits in localStorage.
  while (list.length) {
    try {
      window.localStorage.setItem(key(network), JSON.stringify(list, replacer));
      break;
    } catch {
      list = list.slice(0, -1);
    }
  }
  window.dispatchEvent(new Event(EVENT));
}

export const newChatId = () => `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

export function loadChat<T>(network: string, id: string): T[] {
  return readAll<T>(network).find((c) => c.id === id)?.thread ?? [];
}

export function saveChat<T>(network: string, id: string, title: string, thread: T[]) {
  if (!thread.length) return;
  const rest = readAll<T>(network).filter((c) => c.id !== id);
  writeAll(network, [{ id, title: title.slice(0, 80) || "New chat", updatedAt: Date.now(), thread }, ...rest]);
}

export function deleteChat(network: string, id: string) {
  writeAll(network, readAll(network).filter((c) => c.id !== id));
}

export function useChatList(network: string): ChatSummary[] {
  const [list, setList] = useState<ChatSummary[]>([]);
  useEffect(() => {
    const load = () => setList(readAll(network).map(({ id, title, updatedAt }) => ({ id, title, updatedAt })));
    load();
    window.addEventListener(EVENT, load);
    window.addEventListener("storage", load);
    return () => { window.removeEventListener(EVENT, load); window.removeEventListener("storage", load); };
  }, [network]);
  return list;
}
