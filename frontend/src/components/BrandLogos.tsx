// Official brand-kit vector logos in true brand colors.
// USDC + ETH: cryptocurrency-icons (official brand geometry). Reactive mark: extracted from reactive.network header SVG (with official gradient). Unichain sparkle: extracted from unichain.org wordmark. Base: official Base brand geometry (#0052FF circle + white bar).

export function UsdcLogo({ size = 36 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" xmlns="http://www.w3.org/2000/svg" aria-label="USDC">
      <g fill="none">
        <circle fill="#2775CA" cx="16" cy="16" r="16" />
        <g fill="#FFF">
          <path d="M20.022 18.124c0-2.124-1.28-2.852-3.84-3.156-1.828-.243-2.193-.728-2.193-1.578 0-.85.61-1.396 1.828-1.396 1.097 0 1.707.364 2.011 1.093.182.438.547.668.973.668.547 0 1.032-.486 1.032-1.032v-.244c0-.12-.014-.242-.055-.364-.425-1.336-1.463-2.31-2.971-2.55V9.066c0-.548-.425-.973-.973-.973-.547 0-.973.425-.973.973v1.58c-1.827.243-3.283 1.579-3.283 3.343 0 2.062 1.28 2.792 3.84 3.095 1.706.243 2.192.851 2.192 1.64s-.668 1.52-1.889 1.52c-1.462 0-1.95-.669-2.132-1.276-.122-.425-.547-.729-1.032-.729-.608 0-1.032.486-1.032 1.032v.244c0 .121.014.243.054.365.487 1.458 1.768 2.43 3.283 2.672v1.519c0 .548.426.973.973.973.548 0 .973-.425.973-.973v-1.58c1.828-.243 3.162-1.58 3.162-3.526z" />
          <path d="M12.56 20.775c-2.008-1.093-3.343-3.282-3.343-5.775s1.335-4.682 3.343-5.775c.304-.182.486-.487.486-.851v-.669c0-.425-.365-.851-.79-.851-.121 0-.243.061-.365.122-2.372 1.336-3.951 3.89-3.951 6.961 0 3.07 1.58 5.625 3.951 6.961.121.061.243.122.365.122.425 0 .79-.426.79-.851v-.669c0-.365-.182-.67-.486-.851zm7.943-13.854c-.122-.061-.244-.122-.365-.122-.425 0-.79.426-.79.851v.669c0 .364.182.669.486.851 2.008 1.093 3.343 3.282 3.343 5.775s-1.335 4.682-3.343 5.775c-.304.182-.486.486-.486.851v.669c0 .425.365.851.79.851.121 0 .243-.061.365-.122 2.372-1.336 3.951-3.89 3.951-6.961 0-3.07-1.58-5.625-3.951-7.086z" />
        </g>
      </g>
    </svg>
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
    <svg width={size} height={size} viewBox="0 0 32 32" xmlns="http://www.w3.org/2000/svg" aria-label="Base">
      <circle cx="16" cy="16" r="16" fill="#0052FF" />
      <rect x="7" y="13.4" width="18" height="5.2" rx="0.6" fill="#FFF" />
    </svg>
  );
}

export function UnichainLogo({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 -1 42 43" xmlns="http://www.w3.org/2000/svg" aria-label="Unichain">
      <path fill="#F50DB4" d="M40.8892 19.9632C30.0485 19.9632 21.2697 11.1756 21.2697 0.34375H20.5087V19.9632H0.88916V20.7243C11.7299 20.7243 20.5087 29.5119 20.5087 40.3437H21.2697V20.7243H40.8892V19.9632Z" />
    </svg>
  );
}
