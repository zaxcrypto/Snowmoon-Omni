"use client";

import { ConnectButton } from "@rainbow-me/rainbowkit";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useAccount, useDisconnect, useSwitchChain } from "wagmi";
import { ensureSession, saveSession, storedSession } from "@/lib/session";
import { friendlyWalletError, useAddBaseChain, useEnsureBaseChain, useSignMessage } from "@/lib/walletChain";
import { usdcAbi } from "@/lib/abi";
import { MINT_AMOUNT } from "@/lib/config";
import { formatUsdc, shortAddr } from "@/lib/format";
import { circleSetupMessage, reactiveOffline, useAgentStatus, useCircleUserWallet, useReactiveMcp, useTx, useUsdc } from "@/lib/hooks";
import { useNetwork } from "@/lib/network-provider";
import { McpModal } from "./McpModal";
import { Icon } from "./Icons";
import { UsdcLogo, EthLogo, ReactLogo, BaseLogo, UnichainLogo } from "./BrandLogos";

function Wordmark() {
  // SnowMoon wordmark, ported from the reference repo.
  return (
    <svg height="24" viewBox="0 0 180 34" fill="none" aria-label="SnowMoon" className="block text-ink">
      <g stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M16.8 10.6 C16.3 8.2 13.9 7 10.6 7 C6.9 7 4.6 8.8 4.6 11.4 C4.6 14.2 7.2 15.2 10.8 16.1 C14.6 17 17.2 18.2 17.2 21.4 C17.2 24.2 14.4 26 10.5 26 C6.7 26 4.1 24.3 3.6 21.6" />
        <path d="M24 13 V26" />
        <path d="M24 18.6 C24 14.8 26.8 13 30.5 13 C34.4 13 37 15.2 37 19 V26" />
        <circle cx="49.5" cy="19.5" r="6.5" />
        <path d="M61.5 13 L66 25.6 L71.2 14.8 L76.4 25.6 L81 13" />
        <path d="M94 26 V7.5 L105 21.5 L116 7.5 V26" />
        <circle cx="129.5" cy="19.5" r="6.5" />
        <path d="M134 24.4 L143 14.6" />
        <circle cx="147.5" cy="19.5" r="6.5" />
        <path d="M152 24.4 L160 15.6" />
        <path d="M160 13 V26" />
        <path d="M160 18.6 C160 14.8 162.8 13 166.5 13 C170.4 13 173 15.2 173 19 V26" />
      </g>
    </svg>
  );
}

export function Header() {
  const { address, isConnected, chainId } = useAccount();
  const { isPending: switching } = useSwitchChain();
  const { disconnect } = useDisconnect();
  const { signMessageAsync } = useSignMessage();
  const { data: usdc } = useUsdc();
  const { data: circle, refetch: refetchCircle } = useCircleUserWallet();
  const tx = useTx();
  const { profile, setNetwork } = useNetwork();
  const [mounted, setMounted] = useState(false);
  const [setupOpen, setSetupOpen] = useState(false);
  useEffect(() => {
    const open = () => setSetupOpen(true);
    window.addEventListener("snowmoon:open-circle-setup", open);
    return () => window.removeEventListener("snowmoon:open-circle-setup", open);
  }, []);
  useEffect(() => {
    const open = (e: Event) => {
      const client = (e as CustomEvent<{ client?: string }>).detail?.client ?? "gemini";
      setMcpTab(client);
      if (address && circle?.wallet) { setMcpOpen(true); return; }
      setMcpHint("Connect your wallet and create your SnowMoon wallet first — then Connect AI opens with one-click steps.");
      setTimeout(() => setMcpHint(""), 4200);
    };
    window.addEventListener("snowmoon:open-mcp", open);
    return () => window.removeEventListener("snowmoon:open-mcp", open);
  }, [address, circle?.wallet]);
  const [walletOpen, setWalletOpen] = useState(false);
  const [mcpOpen, setMcpOpen] = useState(false);
  const [mcpTab, setMcpTab] = useState("gemini");
  const [mcpHint, setMcpHint] = useState("");
  const walletPopoverRef = useRef<HTMLDivElement>(null);
  const [creating, setCreating] = useState(false);
  const [steps, setSteps] = useState<string[]>([]);
  const [error, setError] = useState("");
  const wrongChain = isConnected && chainId !== profile.baseChain.id;
  const { ensure: ensureBaseChain, chainName: baseChainName } = useEnsureBaseChain();
  const addChain = useAddBaseChain();
  const [switchError, setSwitchError] = useState("");
  const switchToBase = () => { setSwitchError(""); ensureBaseChain().catch((e) => setSwitchError(friendlyWalletError(e, baseChainName))); };
  useEffect(() => {
    if (profile.id === "testnet" && setupOpen && wrongChain) switchToBase();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile.id, setupOpen, wrongChain]);

  useEffect(() => {
    if (profile.id === "testnet" && isConnected && circle && !circle.wallet) setSetupOpen(true);
  }, [profile.id, isConnected, circle]);

  useEffect(() => {
    const openSetup = () => setSetupOpen(true);
    window.addEventListener("snowmoon:circle-setup", openSetup);
    return () => window.removeEventListener("snowmoon:circle-setup", openSetup);
  }, []);

  useEffect(() => setMounted(true), []);

  const signInAttempted = useRef<string | null>(null);
  const [signInError, setSignInError] = useState("");
  const signIn = useCallback(async () => {
    if (!address) return;
    setSignInError("");
    try { await ensureSession(profile.agentUrl, address, signMessageAsync); }
    catch (e) { setSignInError((e as Error).message); }
  }, [address, profile.agentUrl, signMessageAsync]);
  useEffect(() => {
    if (profile.id !== "testnet" || !isConnected || !address || !circle?.wallet) return;
    if (storedSession(profile.agentUrl, address) || signInAttempted.current === address) return;
    signInAttempted.current = address;
    void signIn();
  }, [profile.id, profile.agentUrl, isConnected, address, circle?.wallet, signIn]);
  useEffect(() => {
    const run = () => void signIn();
    window.addEventListener("snowmoon:sign-in", run);
    return () => window.removeEventListener("snowmoon:sign-in", run);
  }, [signIn]);

  useEffect(() => {
    if (!walletOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!walletPopoverRef.current?.contains(event.target as Node)) setWalletOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setWalletOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [walletOpen]);

  async function setupWallet() {
    if (!address) return;
    setCreating(true);
    setError("");
    try {
      const message = circleSetupMessage(address);
      const signature = await signMessageAsync({ message });
      const response = await fetch(`${profile.agentUrl}/circle/user-wallet`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ owner: address, message, signature }),
      });
      const body = await response.json().catch(() => ({})) as { error?: string; steps?: string[]; session?: { token: string; expiresAt: string } };
      if (!response.ok) throw new Error(body.error || `agent responded ${response.status}`);
      if (body.session) saveSession(profile.agentUrl, address, body.session);
      setSteps(body.steps ?? []);
      await refetchCircle();
    } catch (e) { setError((e as Error).message); }
    finally { setCreating(false); }
  }

  return (
    <header className="topbar">
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 sm:px-6">
        <div className="flex items-center gap-3">
          <Wordmark />
          <span className="badge badge-accent">OMNI</span>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="net-seg" role="group" aria-label="Network">
            {(["testnet", "mainnet"] as const).map((n) => (
              n === "testnet" ? (
                <button key={n} type="button" className={profile.id === n ? "on" : ""} aria-pressed={profile.id === n} onClick={() => setNetwork(n)}>
                  Testnet
                </button>
              ) : (
                <button
                  key={n}
                  type="button"
                  className="net-locked"
                  disabled
                  aria-disabled="true"
                  aria-pressed={false}
                  title="Mainnet deployment is incomplete — Coming Soon. Testnet only for now (Base Sepolia · Unichain Sepolia · Reactive Lasna 5318007)."
                >
                  Mainnet (Coming Soon)
                </button>
              )
            ))}
          </div>
          {isConnected && !wrongChain && profile.id === "testnet" && circle?.wallet && (
            <span className="badge mono !text-xs !text-ink">USDC · {circle.balances["base-sepolia"].usdc}</span>
          )}
          {isConnected && !wrongChain && profile.id !== "testnet" && (
            <span className="badge mono !text-xs !text-ink" title="USDC balance">
              USDC · {formatUsdc(usdc?.balance)}
            </span>
          )}
          {profile.id === "testnet" && circle?.wallet && isConnected && address && (
            <button className="btn btn-sm hdr-pill" title="Connect ChatGPT, Claude, Gemini or Cursor" onClick={() => setMcpOpen(true)}>
              <Icon name="plug" size={13} /> Connect AI
            </button>
          )}
          {profile.id === "testnet" && circle?.wallet && (
            <div className="relative" ref={walletPopoverRef}>
              <button className="btn btn-sm hdr-pill" aria-haspopup="dialog" aria-expanded={walletOpen} aria-controls="circle-wallet-popover" onClick={() => setWalletOpen((open) => !open)}>
                <img src="/favicon.svg" alt="" width={16} height={16} /> SnowMoon · {shortAddr(circle.wallet.address)}
              </button>
              {walletOpen && <CircleWalletPopover address={circle.wallet.address} balances={circle.balances} lreact={circle.lreact} owner={address} onDisconnect={() => { disconnect(); setWalletOpen(false); }} />}
            </div>
          )}
          {wrongChain ? (
            <button className="btn btn-sm btn-neg hdr-pill" disabled={switching} onClick={switchToBase}>
              {switching ? "Switching…" : `Switch to ${profile.baseLabel.split(" · ")[0]}`}
            </button>
          ) : profile.id === "testnet" ? null : profile.canMint ? (
            <button
              className="btn btn-sm"
              disabled={!isConnected || !profile.usdcAddress || !!tx.pending}
              title={!profile.usdcAddress ? "Test USDC address is not configured" : !isConnected ? "Connect a wallet first" : undefined}
              onClick={() =>
                tx.send("mint", { address: profile.usdcAddress!, abi: usdcAbi, functionName: "mint", args: [address!, MINT_AMOUNT] })
              }
            >
              {tx.pending ? "Minting…" : "Mint 1,000 Test USDC"}
            </button>
          ) : null}
          {!(profile.id === "testnet" && circle?.wallet) && <ConnectButton showBalance={false} chainStatus="none" accountStatus="address" />}
        </div>
      </div>
      {mcpOpen && address && (
        <McpModal agentUrl={profile.agentUrl} owner={address} signMessage={signMessageAsync} initialTab={mcpTab} onClose={() => setMcpOpen(false)} />
      )}
      {switchError && <div className="border-t border-line px-7 py-1.5 text-center text-xs text-neg">{switchError} <button className="underline" onClick={() => { setSwitchError(""); void addChain.add(); }}>Add {baseChainName} to Wallet</button></div>}
      {signInError && <div className="border-t border-line px-7 py-1.5 text-center text-xs text-neg">{signInError} <button className="underline" onClick={() => void signIn()}>Sign in again</button></div>}
      {tx.error && <div className="border-t border-line px-7 py-1.5 text-center text-xs text-neg">{tx.error}</div>}
      {mcpHint && <div className="border-t border-line px-7 py-1.5 text-center text-xs text-ink">{mcpHint}</div>}
      {mounted && setupOpen && profile.id === "testnet" && isConnected && createPortal(
        <div className="fixed inset-0 z-[100] bg-black/40">
          <section className="sheet onboarding-sheet" role="dialog" aria-modal="true" aria-label="Create SnowMoon Wallet">
            <div className="p-7">
              <img src="/favicon.svg" alt="SnowMoon" width={36} height={36} className="mb-4" />
              <h2 className="text-lg font-semibold text-ink">Create SnowMoon Wallet</h2>
              {!circle?.wallet && <>
                <p className="mt-1.5 text-sm text-muted">One wallet across Base Sepolia, Unichain Sepolia, and Reactive Lasna.</p>
                <button className="btn-green mt-5" disabled={creating} onClick={() => void setupWallet()}>
                  {creating ? "Creating your wallet…" : "Create SnowMoon Wallet"}
                </button>
                {steps.map((step) => <p key={step} className="mt-2 text-xs text-muted">{step}</p>)}
                <details className="how-it-works mt-4">
                  <summary>How it works</summary>
                  <ul className="mt-2 space-y-1.5">
                    <li>Your connected wallet signs ownership only.</li>
                    <li>Your key is generated on the agent and never leaves it.</li>
                    <li>Encrypted at rest with AES-256-GCM.</li>
                  </ul>
                </details>
              </>}
              {circle?.wallet && <>
                <div className="mt-4 flex items-center gap-2"><code className="mono text-xs">{circle.wallet.address}</code><button className="ghost-btn" onClick={() => void navigator.clipboard.writeText(circle.wallet!.address)}>Copy</button></div>
                {(["base-sepolia", "unichain-sepolia"] as const).map((chain) => {
                  const lowGas = Number(circle.balances[chain].eth) < 0.001;
                  return <p key={chain} className="mt-2 text-xs text-muted">{chain === "base-sepolia" ? "Base Sepolia" : "Unichain Sepolia"}: {circle.balances[chain].eth} ETH gas{lowGas ? ", add gas to continue" : ", ready"}</p>;
                })}
                <a className="btn btn-sm mt-4" href="https://faucet.circle.com" target="_blank" rel="noreferrer">Claim USDC Faucet</a>
                <button className="btn btn-sm ml-2 mt-4" onClick={() => setSetupOpen(false)}>Done</button>
              </>}
              {error && <p className="mt-3 text-xs text-neg">{error}</p>}
            </div>
          </section>
        </div>,
        document.body,
      )}
    </header>
  );
}

const trimDecimals = (raw: string, decimals: number): string => {
  const n = Number(raw);
  if (!Number.isFinite(n)) return "0";
  return n.toFixed(decimals);
};

function ChainLetter({ c }: { c: "B" | "U" | "L" }) {
  if (c === "B") return <span className="cw-chain-badge"><BaseLogo size={14} /></span>;
  if (c === "U") return <span className="cw-chain-badge"><UnichainLogo size={14} /></span>;
  return <span className="cw-chain-badge"><ReactLogo size={14} /></span>;
}

function TokenBadge({ kind }: { kind: "usdc" | "eth" | "react" }) {
  if (kind === "usdc") return <span className="cw-badge"><UsdcLogo size={36} /></span>;
  if (kind === "react") return <span className="cw-badge"><ReactLogo size={30} /></span>;
  return <span className="cw-badge"><EthLogo size={36} /></span>;
}

function AssetRow({ token, chain, primary, secondary, kind, chainLetter, onSend }: {
  token: string; chain: string; primary: string; secondary: string; kind: "usdc" | "eth" | "react"; chainLetter: "B" | "U" | "L"; onSend?: () => void;
}) {
  return (
    <button type="button" className="cw-row" onClick={onSend} title={onSend ? "Send this asset" : undefined}>
      <span className="cw-token-wrap">
        <TokenBadge kind={kind} />
        <ChainLetter c={chainLetter} />
      </span>
      <span className="cw-asset-names">
        <span className="cw-asset-name">{token}</span>
        <span className="cw-asset-sub">{chain}</span>
      </span>
      <span className="cw-asset-vals">
        <span className="cw-asset-primary">{primary}</span>
        <span className="cw-asset-secondary">{secondary}</span>
      </span>
      {onSend && <span className="cw-send-hint">Send ↗</span>}
    </button>
  );
}

function CircleWalletPopover({ address, balances, lreact, owner, onDisconnect }: {
  address: string;
  balances: Record<"base-sepolia" | "unichain-sepolia", { usdc: string; eth: string; error?: string }>;
  lreact?: string;
  owner?: string;
  onDisconnect: () => void;
}) {
  const { profile } = useNetwork();
  const agentStatus = useAgentStatus();
  const reactiveMcp = useReactiveMcp();
  const lasnaHealth = reactiveMcp.data?.networks.lasna ?? reactiveMcp.data?.current;
  const watchdogArmed = !!lasnaHealth && !reactiveOffline(lasnaHealth) && !lasnaHealth.error;
  const reserveReact = lasnaHealth?.balanceReact ?? lreact ?? "0";
  const primaryBeat = agentStatus.data?.primaryAlive === true;
  const backupBeat = agentStatus.data?.backupAlive === true;
  const primaryQuarantined = agentStatus.data?.agentDetails?.primary.quarantined === true;
  const backupQuarantined = agentStatus.data?.agentDetails?.backup.quarantined === true;
  const sendPrompt = (asset: "usdc" | "eth" | "react", chainLabel: string) => () => {
    if (!owner) return;
    const chainWord = chainLabel.toLowerCase().startsWith("base") ? "base" : chainLabel.toLowerCase().startsWith("reactive") ? "on reactive lasna" : "unichain";
    const prompt = asset === "react"
      ? `send all react to ${owner}`
      : `send all ${asset} on ${chainWord} to ${owner}`;
    try { window.sessionStorage.setItem("snowmoon:pending-prefill", prompt); } catch { /* private mode */ }
    window.dispatchEvent(new CustomEvent("snowmoon:goto-chat"));
    window.dispatchEvent(new CustomEvent("snowmoon:prefill-prompt", { detail: { prompt } }));
  };
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (copyTimer.current) clearTimeout(copyTimer.current); }, []);
  const copyAddress = () => {
    void navigator.clipboard.writeText(address);
    setCopied(true);
    if (copyTimer.current) clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => setCopied(false), 1600);
  };
  const total = (parseFloat(balances["base-sepolia"].usdc || "0") + parseFloat(balances["unichain-sepolia"].usdc || "0")).toFixed(2);
  return (
    <div id="circle-wallet-popover" className="popover header-wallet-popover cw-popover" role="dialog" aria-label="Circle wallet">
      <div className="cw-header">
        <img src="/favicon.svg" alt="" width={22} height={22} className="cw-circle-logo" />
        <span className="cw-title">SnowMoon Wallet</span>
        <button className="cw-addr mono" onClick={copyAddress} title="Copy address">{shortAddr(address)}</button>
      </div>
      <div className="cw-total">
        <span className="cw-total-label">Total balance</span>
        <span className="cw-total-val">${total} <span className="cw-total-unit">USDC</span></span>
      </div>
      <div className="cw-assets">
        <AssetRow token="USDC" chain="Base Sepolia" kind="usdc" chainLetter="B"
          primary={`$${trimDecimals(balances["base-sepolia"].usdc, 2)}`}
          secondary={`${trimDecimals(balances["base-sepolia"].usdc, 4)} USDC`}
          onSend={owner ? sendPrompt("usdc", "Base Sepolia") : undefined} />
        <AssetRow token="ETH" chain="Base Sepolia" kind="eth" chainLetter="B"
          primary={`${trimDecimals(balances["base-sepolia"].eth, 4)} ETH`}
          secondary="Gas"
          onSend={owner ? sendPrompt("eth", "Base Sepolia") : undefined} />
        <AssetRow token="USDC" chain="Unichain Sepolia" kind="usdc" chainLetter="U"
          primary={`$${trimDecimals(balances["unichain-sepolia"].usdc, 2)}`}
          secondary={`${trimDecimals(balances["unichain-sepolia"].usdc, 4)} USDC`}
          onSend={owner ? sendPrompt("usdc", "Unichain Sepolia") : undefined} />
        <AssetRow token="ETH" chain="Unichain Sepolia" kind="eth" chainLetter="U"
          primary={`${trimDecimals(balances["unichain-sepolia"].eth, 4)} ETH`}
          secondary="Gas"
          onSend={owner ? sendPrompt("eth", "Unichain Sepolia") : undefined} />
        {lreact !== undefined && (
          <AssetRow token="lREACT" chain="Reactive Lasna" kind="react" chainLetter="L"
            primary={`${trimDecimals(lreact, 4)} lREACT`}
            secondary="Gas"
            onSend={owner ? sendPrompt("react", "Reactive Lasna") : undefined} />
        )}
      </div>
      <div className="cw-watchdog" aria-label="Reactive Watchdog status">
        <div className="cw-watchdog-head">
          <span className="cw-watchdog-title"><ReactLogo size={15} /> Reactive Watchdog</span>
          <span className={`cw-watchdog-state${watchdogArmed ? " is-armed" : ""}`}>{watchdogArmed ? "Armed" : "Checking"}</span>
        </div>
        <div className="cw-wd-rows">
          <div className="cw-wd-row">
            <span className="cw-wd-label">Reserve</span>
            <span className="cw-wd-value">{trimDecimals(reserveReact, 4)} lREACT{typeof lasnaHealth?.activeSubscriptions === "number" ? ` · ${lasnaHealth.activeSubscriptions} subs` : ""} · Lasna 5318007</span>
          </div>
          <div className="cw-wd-row">
            <span className="cw-wd-label">Agents</span>
            <span className="cw-wd-value">
              <i className={`cw-hb${primaryBeat && !primaryQuarantined ? " on" : ""}`} /> Primary · <i className={`cw-hb${backupBeat && !backupQuarantined ? " on" : ""}`} /> Backup
            </span>
          </div>
          <div className="cw-wd-row">
            <span className="cw-wd-label">Explorers</span>
            <span className="cw-wd-value cw-wd-links" aria-label="Three-chain proof explorer links">
              <a href={`${profile.basescanUrl}/address/${address}`} target="_blank" rel="noreferrer"><BaseLogo size={12} /> Base ↗</a>
              <span className="cw-wd-sep">·</span>
              <a href={`${profile.reactscanUrl}/address/0xfb4a932AcA48BA48e0E2ff6650d9360E68C92f48`} target="_blank" rel="noreferrer"><ReactLogo size={12} /> Lasna ↗</a>
              <span className="cw-wd-sep">·</span>
              <a href={`https://unichain-sepolia.blockscout.com/address/${address}`} target="_blank" rel="noreferrer"><UnichainLogo size={12} /> Unichain ↗</a>
            </span>
          </div>
        </div>
      </div>
      <div className="cw-copy-wrap">
        <button className="cw-copy-btn" onClick={copyAddress}>
          <Icon name={copied ? "check" : "copy"} size={13} />
          {copied ? "Copied ✓" : "Copy Wallet Address"}
        </button>
      </div>
      <div className="cw-secondary">
        <a className="cw-secondary-btn" href="https://faucet.circle.com" target="_blank" rel="noreferrer">Claim USDC Faucet</a>
        <button className="cw-secondary-btn" onClick={onDisconnect}>Disconnect</button>
      </div>
    </div>
  );
}
