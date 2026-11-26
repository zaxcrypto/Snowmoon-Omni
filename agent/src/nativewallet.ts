import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { getAddress, isAddress, type Address } from "viem";
import { kvGet, kvSet } from "./db.js";

// SnowMoon Native Wallet — a standard EVM EOA generated per authenticated user.
// The private key is encrypted at rest with AES-256-GCM (unique random IV per
// wallet) using the server-side WALLET_ENCRYPTION_KEY, and only ever exists in
// memory for the duration of a signing operation. Keys are never logged,
// returned, or exposed in any API response or tool output.

export interface NativeWallet { address: Address }

function encryptionKey(): Buffer {
  const raw = (process.env.WALLET_ENCRYPTION_KEY || "").trim();
  if (!/^[0-9a-fA-F]{64}$/.test(raw)) throw new Error("WALLET_ENCRYPTION_KEY must be a 64-char hex string (32 bytes)");
  return Buffer.from(raw, "hex");
}

export function walletCryptoConfigured(): boolean {
  return /^[0-9a-fA-F]{64}$/.test((process.env.WALLET_ENCRYPTION_KEY || "").trim());
}

export function encryptPrivateKey(pk: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const data = Buffer.concat([cipher.update(pk, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("hex")}:${tag.toString("hex")}:${data.toString("hex")}`;
}

export function decryptPrivateKey(payload: string): string {
  const [v, ivHex, tagHex, dataHex] = payload.split(":");
  if (v !== "v1" || !ivHex || !tagHex || !dataHex) throw new Error("corrupted wallet vault entry");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  return Buffer.concat([decipher.update(Buffer.from(dataHex, "hex")), decipher.final()]).toString("utf8");
}

const cache = new Map<string, NativeWallet>();
const pending = new Map<string, Promise<{ wallet: NativeWallet; created: boolean }>>();

export async function getUserNativeWallet(owner: Address): Promise<NativeWallet | null> {
  const key = owner.toLowerCase();
  const hit = cache.get(key);
  if (hit) return hit;
  const stored = await kvGet(`native:user:${key}`);
  if (!stored) return null;
  try {
    const parsed = JSON.parse(stored) as { address?: string };
    if (!parsed.address || !isAddress(parsed.address)) return null;
    const wallet = { address: getAddress(parsed.address) };
    cache.set(key, wallet);
    return wallet;
  } catch { return null; }
}

/** 1-click provisioning: generate the EOA once, store it encrypted, reuse forever. */
export function ensureUserNativeWallet(owner: Address): Promise<{ wallet: NativeWallet; created: boolean }> {
  const key = owner.toLowerCase();
  const inFlight = pending.get(key);
  if (inFlight) return inFlight;
  const run = (async () => {
    const existing = await getUserNativeWallet(owner);
    if (existing) return { wallet: existing, created: false };
    const pk = generatePrivateKey();
    const account = privateKeyToAccount(pk);
    const wallet: NativeWallet = { address: account.address };
    await kvSet(`native:user:${key}`, JSON.stringify({ address: wallet.address, vault: encryptPrivateKey(pk), createdAt: Date.now() }));
    await kvSet(`native:address:${wallet.address.toLowerCase()}`, key);
    cache.set(key, wallet);
    return { wallet, created: true };
  })().finally(() => pending.delete(key));
  pending.set(key, run);
  return run;
}

/** Resolve an owner from a wallet address (reverse lookup for task execution). */
export async function ownerForNativeWallet(address: Address): Promise<Address | null> {
  const owner = await kvGet(`native:address:${address.toLowerCase()}`);
  return owner && isAddress(owner) ? getAddress(owner) : null;
}

/** Decrypt-in-memory signing account. The key material lives only inside the returned object
 *  for the lifetime of the caller's signing operation and is never serialized anywhere. */
export async function nativeSigningAccount(owner: Address): Promise<PrivateKeyAccount | null> {
  const stored = await kvGet(`native:user:${owner.toLowerCase()}`);
  if (!stored) return null;
  try {
    const parsed = JSON.parse(stored) as { vault?: string };
    if (!parsed.vault) return null;
    return privateKeyToAccount(decryptPrivateKey(parsed.vault) as `0x${string}`);
  } catch { return null; }
}

export async function nativeSigningAccountForAddress(address: Address): Promise<PrivateKeyAccount | null> {
  const owner = await ownerForNativeWallet(address);
  return owner ? nativeSigningAccount(owner) : null;
}
