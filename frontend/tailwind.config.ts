import type { Config } from "tailwindcss";

export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        canvas: "#F8F9FA",
        ink: "#0F172A",
        steel: "#1E40AF",
        telemetry: "#0369A1",
        free: "#15803D",
        building: "#B45309",
        congested: "#B91C1C",
        line: "#CBD5E1",
      },
      fontFamily: {
        sans: ["Inter", "IBM Plex Sans", "system-ui", "sans-serif"],
        mono: ["JetBrains Mono", "IBM Plex Mono", "ui-monospace", "monospace"],
      },
      boxShadow: {
        panel: "0 1px 2px rgba(15, 23, 42, 0.04)",
      },
      borderRadius: {
        panel: "6px",
      },
    },
  },
  plugins: [],
} satisfies Config;
