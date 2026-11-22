"use client";

import { useCallback, useState } from "react";
import { numberToHex, type Chain, type Hex } from "viem";
import { useAccount, useSignMessage as useWagmiSignMessage, useSwitchChain } from "wagmi";
import { useNetwork } from "./network-provider";

type Eip1193 = { request: (args: { method: string; params?: unknown[] }) => Promise<unknown> };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const errCode = (e: unknown) => (e as { code?: number; cause?: { code?: number } })?.code ?? (e as { cause?: { code?: number } })?.cause?.code;

function addChainParams(chain: Chain, rpcUrl: string) {
  return {
    chainId: numberToHex(chain.id),
    chainName: chain.name,
    nativeCurrency: chain.nativeCurrency,
    rpcUrls: [rpcUrl],
    blockExplorerUrls: chain.blockExplorers ? [chain.blockExplorers.default.url] : [],
  };
}

async function walletChainId(provider: Eip1193) {
  return Number.parseInt(String(await provider.request({ method: "eth_chainId" })), 16);
}

/** Turns raw wallet/wagmi errors into a sentence a non-technical user understands. */
export function friendlyWalletError(e: unknown, chainName: string): string {
  const raw = `${(e as { shortMessage?: string })?.shortMessage ?? ""} ${(e as Error)?.message ?? String(e)}`;
  const code = errCode(e);
  if (code === 4001 || /user (rejected|denied)|rejected the request|cancel/i.test(raw)) return "You cancelled the request in your wallet. Try again when you're ready.";
  if (/does not match the connection's chain|chain mismatch|switch.*chain|wrong network/i.test(raw)) return `Your wallet is on a different network. Approve the switch to ${chainName} in your wallet, or use "Add ${chainName} to Wallet" below.`;
  if (code === 4902 || /unrecognized chain|not been added|unknown chain/i.test(raw)) return `${chainName} isn't in your wallet yet. Click "Add ${chainName} to Wallet" below.`;
  if (code === -32002 || /already pending/i.test(raw)) return "Your wallet already has a request open. Open your wallet extension to finish it.";
  return raw.trim().split("\n")[0] ?? "Something went wrong in your wallet.";
}

/** Switches the connected wallet to the active network's Base chain, adding it to the wallet first if missing. */
export function useEnsureBaseChain() {
  const { connector } = useAccount();
  const { switchChainAsync } = useSwitchChain();
  const { profile } = useNetwork();
  const chain = profile.baseChain as Chain;
  const chainName = chain.name;

  const addToWallet = useCallback(async () => {
    const provider = (await connector?.getProvider()) as Eip1193 | undefined;
    if (!provider) throw new Error("Connect your wallet first.");
    await provider.request({ method: "wallet_addEthereumChain", params: [addChainParams(chain, profile.baseRpc)] });
    if ((await walletChainId(provider)) !== chain.id) {
      await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: numberToHex(chain.id) }] });
    }
  }, [connector, chain, profile.baseRpc]);

  const ensure = useCallback(async () => {
    const provider = (await connector?.getProvider()) as Eip1193 | undefined;
    if (!provider) return;
    if ((await walletChainId(provider)) === chain.id) return;
    try {
      await switchChainAsync({ chainId: profile.baseChain.id });
    } catch (e) {
      if (errCode(e) === 4001) throw e;
      await addToWallet();
    }
    for (let i = 0; i < 20 && (await walletChainId(provider)) !== chain.id; i++) await sleep(150);
    await sleep(250);
  }, [connector, chain.id, profile.baseChain.id, switchChainAsync, addToWallet]);

  return { ensure, addToWallet, chainName };
}

/** Drop-in for wagmi's useSignMessage that switches to the right network first and reports plain-English errors. */
export function useSignMessage() {
  const { signMessageAsync: wagmiSign } = useWagmiSignMessage();
  const { ensure, chainName } = useEnsureBaseChain();
  const signMessageAsync = useCallback(async (args: { message: string }): Promise<Hex> => {
    try {
      await ensure();
      return await wagmiSign(args);
    } catch (e) {
      throw new Error(friendlyWalletError(e, chainName));
    }
  }, [ensure, wagmiSign, chainName]);
  return { signMessageAsync };
}

/** State wrapper for the manual "Add <chain> to Wallet" button. */
export function useAddBaseChain() {
  const { addToWallet, chainName } = useEnsureBaseChain();
  const [state, setState] = useState<"idle" | "adding" | "added" | "error">("idle");
  const [error, setError] = useState("");
  const add = useCallback(async () => {
    setState("adding");
    setError("");
    try { await addToWallet(); setState("added"); }
    catch (e) { setError(friendlyWalletError(e, chainName)); setState("error"); }
  }, [addToWallet, chainName]);
  return { add, state, error, chainName };
}
