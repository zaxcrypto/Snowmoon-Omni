import { randomBytes } from "node:crypto";
import { parseAbi, parseSignature, verifyTypedData, type Address, type Hex, type LocalAccount, type PublicClient, type WalletClient } from "viem";

/**
 * x402 "exact" payments over EIP-3009 transferWithAuthorization, ported from Snapfall's sidecar wire format.
 * v2 carries the challenge in a base64 `payment-required` header; v1 in the 402 body. We emit both.
 * Settlement uses a self-facilitator: the seller's relayer wallet broadcasts the signed authorization on
 * Base Sepolia. `X402_FACILITATOR=circle` is the slot for a Circle Gateway facilitator on mainnet.
 */
export const NETWORK = "eip155:84532";
export const CHAIN_ID = 84532;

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

const domain = (asset: Address, a: AcceptOption) => ({
  name: a.extra?.name ?? "Mock USD Coin", version: a.extra?.version ?? "2", chainId: CHAIN_ID, verifyingContract: asset,
});

export function buildChallenge(o: { payTo: Address; amount: bigint; asset: Address; description: string }): PaymentChallenge {
  return {
    x402Version: 2,
    accepts: [{ scheme: "exact", network: NETWORK, amount: o.amount.toString(), asset: o.asset, payTo: o.payTo,
      maxTimeoutSeconds: 180, description: o.description, extra: { name: "Mock USD Coin", version: "2" } }],
  };
}

export async function readChallenge(res: Response): Promise<PaymentChallenge | null> {
  const h = res.headers.get("payment-required");
  if (h) { const d = decodeB64<PaymentChallenge>(h.trim()); if (d && Array.isArray(d.accepts)) return d; }
  try { const b = (await res.json()) as PaymentChallenge; if (b && Array.isArray(b.accepts)) return b; } catch { /* no body */ }
  return null;
}

/** Buyer: sign an EIP-3009 authorization for exactly the challenged amount and payee. */
export async function signPayment(account: LocalAccount, accept: AcceptOption): Promise<PaymentPayload> {
  const now = Math.floor(Date.now() / 1000);
  const authorization: Authorization = {
    from: account.address, to: accept.payTo, value: accept.amount, validAfter: "0",
    validBefore: String(now + accept.maxTimeoutSeconds), nonce: `0x${randomBytes(32).toString("hex")}`,
  };
  const signature = await account.signTypedData({
    domain: domain(accept.asset, accept), types: TRANSFER_WITH_AUTHORIZATION_TYPES, primaryType: "TransferWithAuthorization",
    message: { ...authorization, value: BigInt(authorization.value), validAfter: 0n, validBefore: BigInt(authorization.validBefore) },
  });
  return { x402Version: 2, scheme: "exact", network: accept.network, payload: { signature, authorization } };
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
