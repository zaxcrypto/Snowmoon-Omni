import type { Config } from "tailwindcss";

// Colour tokens ported from zaxcrypto/SnowMoon (public/index.html :root).
const config: Config = {
  content: ["./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        bg: "var(--bg)",
        well: "var(--well)",
        panel: { DEFAULT: "var(--panel)", 2: "var(--panel-2)", 3: "var(--panel-3)" },
        line: { DEFAULT: "var(--border)", 2: "var(--border-2)" },
        ink: { DEFAULT: "var(--text)", 2: "var(--text-2)" },
        muted: { DEFAULT: "var(--muted)", 2: "var(--muted-2)" },
        pos: "var(--pos)",
        neg: "var(--neg)",
        snow: "var(--snow)",
      },
      fontFamily: {
        sans: ["var(--font-sans)", "ui-sans-serif", "system-ui", "sans-serif"],
        mono: ["var(--font-mono)", "ui-monospace", "SFMono-Regular", "Menlo", "monospace"],
      },
      borderRadius: { card: "24px", md2: "18px", sm2: "14px" },
    },
  },
  plugins: [],
};

export default config;
