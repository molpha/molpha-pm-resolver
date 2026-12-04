/** Text wordmark for this fork (the upstream pm/amm lockup belongs to pm-AMM). */
export function Wordmark({ size = 16, tone = "light" }: { size?: number; tone?: "light" | "dark" }) {
  const color = tone === "light" ? "var(--text-hi)" : "var(--bg)";
  const dim = tone === "light" ? "var(--muted)" : "oklch(0.45 0.01 70)";
  return (
    <span
      className="inline-flex items-baseline gap-[0.35em]"
      style={{ color, fontFamily: "var(--font-sans)", fontSize: size, fontWeight: 500, letterSpacing: "-0.02em", lineHeight: 1 }}
    >
      molpha
      <span style={{ color: dim, fontFamily: "var(--font-mono)", fontSize: size * 0.72, letterSpacing: "0.02em" }}>
        resolver
      </span>
    </span>
  );
}
