import { randomBytes } from "node:crypto";
import { parseAbi, parseSignature, verifyTypedData, type Address, type Hex, type LocalAccount, type PublicClient, type WalletClient } from "viem";
import { NETWORK_PROFILE } from "./network.js";

/**
 * x402 "exact" payments over EIP-3009 transferWithAuthorization, ported from Snapfall's sidecar wire format.
 * v2 carries the challenge in a base64 `payment-required` header; v1 in the 402 body. We emit both.
 * Settlement uses a self-facilitator: the seller's relayer wallet broadcasts the signed authorization on
 * Base Sepolia. `X402_FACILITATOR=circle` is the slot for a Circle Gateway facilitator on mainnet.
 */
export const tokenMetadataAbi = parseAbi([
  "function name() view returns (string)",
  "function version() view returns (string)",
]);
let tokenName: string | undefined = NETWORK_PROFILE.name === "base" ? "USD Coin" : undefined;
let tokenVersion: string | undefined = NETWORK_PROFILE.name === "base" ? "2" : undefined;
export function setTokenDomain(name: string, version: string) {
  tokenName = name;
  tokenVersion = version;
}

function loadedTokenDomain() {
  if (!tokenName || !tokenVersion) throw new Error("USDC EIP-712 domain has not been loaded from the token contract");
  return { name: tokenName, version: tokenVersion };
}

export interface AcceptOption {
  scheme: "exact"; network: string; amount: string; asset: Address; payTo: Address; maxTimeoutSeconds: number;
  description?: string; extra?: { name?: string; version?: string };
}
export interface PaymentChallenge { x402Version: 1 | 2; accepts: AcceptOption[]; error?: string }
export interface Authorization { from: Address; to: Address; value: string; validAfter: string; validBefore: string; nonce: Hex }
export interface PaymentPayload { x402Version: 1 | 2; scheme: "exact"; network: string; payload: { signature: Hex; authorization: Authorization } }

export const TRANSFER_WITH_AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
  ],
} as const;

const usdc3009Abi = parseAbi([
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
]);

export const encodeB64 = (v: unknown) => Buffer.from(JSON.stringify(v), "utf8").toString("base64");
export function decodeB64<T>(s: string): T | null {
  try { return JSON.parse(Buffer.from(s, "base64").toString("utf8")) as T; } catch { return null; }
}

const domain = (asset: Address, a: AcceptOption) => {
  const loaded = loadedTokenDomain();
  return {
    name: a.extra?.name ?? loaded.name,
    version: a.extra?.version ?? loaded.version,
    chainId: NETWORK_PROFILE.chainId,
    verifyingContract: asset,
  };
};

export function buildChallenge(o: { payTo: Address; amount: bigint; asset: Address; description: string }): PaymentChallenge {
  const metadata = loadedTokenDomain();
  return {
    x402Version: 2,
    accepts: [{ scheme: "exact", network: NETWORK_PROFILE.caip2, amount: o.amount.toString(), asset: o.asset, payTo: o.payTo,
      maxTimeoutSeconds: 180, description: o.description, extra: metadata }],
  };
}

export async function readChallenge(res: Response): Promise<PaymentChallenge | null> {
  const h = res.headers.get("payment-required");
  if (h) { const d = decodeB64<PaymentChallenge>(h.trim()); if (d && Array.isArray(d.accepts)) return d; }
  try { const b = (await res.json()) as PaymentChallenge; if (b && Array.isArray(b.accepts)) return b; } catch { /* no body */ }
  return null;
}

/** Buyer: sign an EIP-3009 authorization for exactly the challenged amount and payee. */
export async function signPayment(account: LocalAccount, accept: AcceptOption, version: 1 | 2 = 2): Promise<PaymentPayload> {
  const now = Math.floor(Date.now() / 1000);
  const authorization: Authorization = {
    from: account.address, to: accept.payTo, value: accept.amount, validAfter: "0",
    validBefore: String(now + accept.maxTimeoutSeconds), nonce: `0x${randomBytes(32).toString("hex")}`,
  };
  const signature = await account.signTypedData({
    domain: domain(accept.asset, accept), types: TRANSFER_WITH_AUTHORIZATION_TYPES, primaryType: "TransferWithAuthorization",
    message: { ...authorization, value: BigInt(authorization.value), validAfter: 0n, validBefore: BigInt(authorization.validBefore) },
  });
  return { x402Version: version, scheme: "exact", network: accept.network, payload: { signature, authorization } };
}

/** Seller: the signature must be the payer's and match the challenged payee, amount and network. */
export async function verifyPayment(p: PaymentPayload, accept: AcceptOption): Promise<string | null> {
  const a = p?.payload?.authorization;
  if (!a || p.scheme !== "exact" || p.network !== accept.network) return "wrong scheme or network";
  if (a.to.toLowerCase() !== accept.payTo.toLowerCase()) return "wrong payee";
  if (BigInt(a.value) !== BigInt(accept.amount)) return "wrong amount";
  if (Number(a.validBefore) <= Math.floor(Date.now() / 1000) + 5) return "authorization expired";
  const ok = await verifyTypedData({
    address: a.from, domain: domain(accept.asset, accept), types: TRANSFER_WITH_AUTHORIZATION_TYPES,
    primaryType: "TransferWithAuthorization", signature: p.payload.signature,
    message: { ...a, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore) },
  }).catch(() => false);
  return ok ? null : "bad signature";
}

export async function verifyWithFacilitator(p: PaymentPayload, accept: AcceptOption): Promise<string | null> {
  const mode = process.env.X402_FACILITATOR || "self";
  if (mode === "self") return verifyPayment(p, accept);
  if (mode !== "http" && mode !== "circle") return `unsupported X402_FACILITATOR: ${mode}`;
  const url = process.env.X402_FACILITATOR_URL;
  if (!url) return "X402_FACILITATOR_URL is required for HTTP mode";
  const response = await fetch(`${url.replace(/\/+$/, "")}/verify`, {
    method: "POST",
    headers: facilitatorHeaders(),
    body: JSON.stringify({ x402Version: p.x402Version, paymentPayload: p, paymentRequirements: accept }),
  });
  if (!response.ok) return `facilitator verify failed (HTTP ${response.status})`;
  const result = await response.json() as { isValid?: boolean; invalidReason?: string; error?: string };
  return result.isValid ? null : result.invalidReason || result.error || "facilitator rejected payment";
}

export async function settleWithFacilitator(
  wallet: WalletClient, pub: PublicClient, asset: Address, p: PaymentPayload, accept: AcceptOption,
): Promise<Hex> {
  const mode = process.env.X402_FACILITATOR || "self";
  if (mode === "self") return settlePayment(wallet, pub, asset, p);
  if (mode !== "http" && mode !== "circle") throw new Error(`unsupported X402_FACILITATOR: ${mode}`);
  const url = process.env.X402_FACILITATOR_URL;
  if (!url) throw new Error("X402_FACILITATOR_URL is required for HTTP mode");
  const response = await fetch(`${url.replace(/\/+$/, "")}/settle`, {
    method: "POST",
    headers: facilitatorHeaders(),
    body: JSON.stringify({ x402Version: p.x402Version, paymentPayload: p, paymentRequirements: accept }),
  });
  if (!response.ok) throw new Error(`facilitator settle failed (HTTP ${response.status})`);
  const result = await response.json() as { transaction?: string; txHash?: string; settleTx?: string };
  const hash = result.settleTx || result.transaction || result.txHash;
  if (!hash || !/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error("facilitator response did not include a transaction hash");
  return hash as Hex;
}

function facilitatorHeaders(): Record<string, string> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (process.env.X402_FACILITATOR_AUTH) headers.authorization = `Bearer ${process.env.X402_FACILITATOR_AUTH}`;
  return headers;
}

/** Self-facilitator: broadcast the authorization and confirm the receipt on-chain before the work is released. */
export async function settlePayment(wallet: WalletClient, pub: PublicClient, asset: Address, p: PaymentPayload): Promise<Hex> {
  const a = p.payload.authorization;
  const sig = parseSignature(p.payload.signature);
  const v = Number(sig.v ?? BigInt(27 + (sig.yParity ?? 0)));
  const hash = await wallet.writeContract({
    address: asset, abi: usdc3009Abi, functionName: "transferWithAuthorization", chain: wallet.chain, account: wallet.account!,
    args: [a.from, a.to, BigInt(a.value), BigInt(a.validAfter), BigInt(a.validBefore), a.nonce, v, sig.r, sig.s],
  });
  const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 90_000 });
  if (receipt.status !== "success") throw new Error(`transferWithAuthorization reverted (${hash})`);
  return hash;
}
