// Official brand-kit vector logos in true brand colors.
// USDC + ETH: cryptocurrency-icons (official brand geometry). Reactive mark: extracted from reactive.network header SVG (with official gradient). Unichain sparkle: extracted from unichain.org wordmark. Base: official Base brand geometry (#0052FF circle + white bar).

/** Canonical USDC brand mark — single reusable component backed by the official brand asset at /icons/usdc.png
 *  (the exact user-supplied Circle logo). Every USDC badge/icon in the app must render through this component. */
export function UsdcLogo({ size = 36, className = "" }: { size?: number; className?: string }) {
  return (
    <img
      src="/icons/usdc.png"
      width={size}
      height={size}
      alt="USDC"
      className={`shrink-0 inline-block align-middle ${className}`.trim()}
      style={{ width: size, height: size }}
    />
  );
}

export function EthLogo({ size = 36 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" xmlns="http://www.w3.org/2000/svg" aria-label="ETH">
      <g fill="none" fillRule="evenodd">
        <circle cx="16" cy="16" r="16" fill="#627EEA" />
        <g fill="#FFF" fillRule="nonzero">
          <path fillOpacity=".602" d="M16.498 4v8.87l7.497 3.35z" />
          <path d="M16.498 4L9 16.22l7.498-3.35z" />
          <path fillOpacity=".602" d="M16.498 21.968v6.027L24 17.616z" />
          <path d="M16.498 27.995v-6.028L9 17.616z" />
          <path fillOpacity=".2" d="M16.498 20.573l7.497-4.353-7.497-3.348z" />
          <path fillOpacity=".602" d="M9 16.22l7.498 4.353v-7.701z" />
        </g>
      </g>
    </svg>
  );
}

export function ReactLogo({ size = 36 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 84 84" xmlns="http://www.w3.org/2000/svg" aria-label="Reactive Network">
      <defs>
        <linearGradient id="rnBrandGrad" x1="0.0759277" y1="0" x2="84.0759" y2="84" gradientUnits="userSpaceOnUse">
          <stop stopColor="#62D0FF" />
          <stop offset="0.5" stopColor="#3C2EFF" />
          <stop offset="1" stopColor="#CBB5FF" />
        </linearGradient>
      </defs>
      <path d="M18.4509 44.625L44.7009 18.375V39.375H65.7009L39.4509 65.625V44.625H18.4509Z" fill="url(#rnBrandGrad)" />
    </svg>
  );
}

export function BaseLogo({ size = 16 }: { size?: number }) {
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src="/base-logo.png"
      width={size}
      height={size}
      alt="Base"
      aria-label="Base"
      style={{ borderRadius: "50%", objectFit: "cover", display: "inline-block", flex: "none", verticalAlign: "middle" }}
    />
  );
}

export function UnichainLogo({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 -1 42 43" xmlns="http://www.w3.org/2000/svg" aria-label="Unichain">
      <path fill="#F50DB4" d="M40.8892 19.9632C30.0485 19.9632 21.2697 11.1756 21.2697 0.34375H20.5087V19.9632H0.88916V20.7243C11.7299 20.7243 20.5087 29.5119 20.5087 40.3437H21.2697V20.7243H40.8892V19.9632Z" />
    </svg>
  );
}

export function TelegramLogo({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" aria-label="Telegram">
      <path fill="#26A5E4" d="M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z" />
    </svg>
  );
}

export function EnsLogo({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" aria-label="ENS">
      <circle cx="12" cy="12" r="12" fill="#0080BC" />
      <path fill="#FFF" d="M12 4.5c2.6 0 4.9 1.3 6.2 3.3l-2 1.2A5.2 5.2 0 0 0 12 6.9c-1.5 0-2.9.7-3.8 1.7l3.8 2.3c2.9 1.7 4.6 3.6 4.6 5.4 0 1.9-1.9 3.2-4.6 3.2s-4.9-1.3-6.2-3.3l2-1.2a5.2 5.2 0 0 0 4.2 2.1c1.5 0 2.4-.5 2.4-1.3 0-.7-.8-1.4-2.9-2.6-2.9-1.7-4.3-3.2-4.3-5.1C7.2 6 9.3 4.5 12 4.5z" />
    </svg>
  );
}

export function EmailLogo({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" fill="none" aria-label="Email">
      <rect x="2.5" y="5" width="19" height="14" rx="2.5" stroke="#71717a" strokeWidth="1.8" />
      <path d="M4 7l8 6 8-6" stroke="#71717a" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
