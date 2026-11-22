"use client";

import { useEffect, useState } from "react";
import type { Address, Hex } from "viem";

type Sign = (args: { message: string }) => Promise<Hex>;
interface StoredSession { token: string; expiresAt: string }

const storageKey = (agentUrl: string, owner: Address) => `snowmoon.session.${agentUrl}.${owner.toLowerCase()}`;
const EVENT = "snowmoon:session";

export function storedSession(agentUrl: string, owner: Address | undefined): string | null {
  if (!owner || typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(storageKey(agentUrl, owner));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredSession;
    if (!parsed.token || Date.parse(parsed.expiresAt) < Date.now() + 60_000) return null;
    return parsed.token;
  } catch { return null; }
}

export function saveSession(agentUrl: string, owner: Address, session: StoredSession) {
  window.localStorage.setItem(storageKey(agentUrl, owner), JSON.stringify(session));
  window.dispatchEvent(new CustomEvent(EVENT));
}

export function clearSession(agentUrl: string, owner: Address) {
  window.localStorage.removeItem(storageKey(agentUrl, owner));
  window.dispatchEvent(new CustomEvent(EVENT));
}

export function onSessionChange(listener: () => void) {
  window.addEventListener(EVENT, listener);
  window.addEventListener("storage", listener);
  return () => { window.removeEventListener(EVENT, listener); window.removeEventListener("storage", listener); };
}

export const signInMessage = (owner: Address) => `SnowMoon Omni Sign-In\nOwner: ${owner.toLowerCase()}\nTimestamp: ${new Date().toISOString()}`;

const inflight = new Map<string, Promise<string>>();

/** Returns the stored sign-in session, or asks the external wallet for its one login signature. */
export async function ensureSession(agentUrl: string, owner: Address, signMessage: Sign): Promise<string> {
  const existing = storedSession(agentUrl, owner);
  if (existing) return existing;
  const key = storageKey(agentUrl, owner);
  const pending = inflight.get(key);
  if (pending) return pending;
  const run = (async () => {
    const message = signInMessage(owner);
    const signature = await signMessage({ message });
    const response = await fetch(`${agentUrl}/circle/session`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ owner, message, signature }),
    });
    const body = (await response.json().catch(() => ({}))) as { token?: string; expiresAt?: string; error?: string };
    if (!response.ok || !body.token || !body.expiresAt) throw new Error(body.error || `sign-in failed (${response.status})`);
    saveSession(agentUrl, owner, { token: body.token, expiresAt: body.expiresAt });
    return body.token;
  })();
  inflight.set(key, run);
  try { return await run; } finally { inflight.delete(key); }
}

/** POSTs to the agent with the session bearer token; signs in again once if the session expired. */
export async function sessionPost(agentUrl: string, path: string, owner: Address, payload: unknown, signMessage: Sign): Promise<Response> {
  const send = async () => fetch(`${agentUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${await ensureSession(agentUrl, owner, signMessage)}` },
    body: JSON.stringify(payload),
  });
  let response = await send();
  if (response.status === 401) { clearSession(agentUrl, owner); response = await send(); }
  return response;
}

/** Live sign-in token for the owner (re-reads on sign-in, sign-out and other tabs). */
export function useSessionToken(agentUrl: string, owner: Address | undefined): string | null {
  const [token, setToken] = useState<string | null>(null);
  useEffect(() => {
    const read = () => setToken(storedSession(agentUrl, owner));
    read();
    return onSessionChange(read);
  }, [agentUrl, owner]);
  return token;
}
