"use client";

import { RainbowKitProvider, darkTheme, lightTheme } from "@rainbow-me/rainbowkit";
import "@rainbow-me/rainbowkit/styles.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { WagmiProvider } from "wagmi";
import { baseSepolia } from "wagmi/chains";
import { ThemeProvider, useTheme } from "@/lib/theme";
import { wagmiConfig } from "@/lib/wagmi";

const rkDark = darkTheme({ accentColor: "#27272a", accentColorForeground: "#fafafa", borderRadius: "large", overlayBlur: "small" });
const rkLight = lightTheme({ accentColor: "#18181b", accentColorForeground: "#fafafa", borderRadius: "large", overlayBlur: "small" });

export function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(() => new QueryClient());
  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <RainbowKitWrapper>{children}</RainbowKitWrapper>
        </ThemeProvider>
      </QueryClientProvider>
    </WagmiProvider>
  );
}

function RainbowKitWrapper({ children }: { children: ReactNode }) {
  const { theme } = useTheme();
  return (
    <RainbowKitProvider theme={theme === "light" ? rkLight : rkDark} initialChain={baseSepolia} modalSize="compact">
      {children}
    </RainbowKitProvider>
  );
}
