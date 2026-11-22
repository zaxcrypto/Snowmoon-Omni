"use client";

import { RainbowKitProvider, darkTheme, lightTheme } from "@rainbow-me/rainbowkit";
import "@rainbow-me/rainbowkit/styles.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { WagmiProvider } from "wagmi";
import { base } from "wagmi/chains";
import { ThemeProvider, useTheme } from "@/lib/theme";
import { NetworkProvider } from "@/lib/network-provider";
import { wagmiConfig } from "@/lib/wagmi";

const rkDark = darkTheme({ accentColor: "#10b981", accentColorForeground: "#ffffff", borderRadius: "large", overlayBlur: "small" });
const rkLight = lightTheme({ accentColor: "#10b981", accentColorForeground: "#ffffff", borderRadius: "large", overlayBlur: "small" });

export function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(() => new QueryClient());
  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <NetworkProvider>
          <ThemeProvider>
            <RainbowKitWrapper>{children}</RainbowKitWrapper>
          </ThemeProvider>
        </NetworkProvider>
      </QueryClientProvider>
    </WagmiProvider>
  );
}

function RainbowKitWrapper({ children }: { children: ReactNode }) {
  const { theme } = useTheme();
  return (
    <RainbowKitProvider theme={theme === "light" ? rkLight : rkDark} initialChain={base} modalSize="compact">
      {children}
    </RainbowKitProvider>
  );
}
