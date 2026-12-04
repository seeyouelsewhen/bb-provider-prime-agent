/** "just now", "3m ago", "in 5m", "2h ago", "3d ago": relative to `now`, from epoch ms or an ISO string. */
export function relativeTime(when: number | string | null | undefined, now = Date.now()): string {
  const at = typeof when === "string" ? Date.parse(when) : when;
  if (at === null || at === undefined || Number.isNaN(at)) return "—";
  const seconds = Math.round((at - now) / 1000);
  const abs = Math.abs(seconds);
  if (abs < 45) return seconds > 0 ? "in a moment" : "just now";
  const [value, unit] =
    abs < 3600
      ? [Math.round(abs / 60), "m"]
      : abs < 86400
        ? [Math.round(abs / 3600), "h"]
        : [Math.round(abs / 86400), "d"];
  return seconds > 0 ? `in ${value}${unit}` : `${value}${unit} ago`;
}

/** $0.42, $12.40, $8,078: cents under a hundred dollars, whole dollars above. */
export const money = (usd: number): string =>
  usd >= 100 ? `$${Math.round(usd).toLocaleString("en-US")}` : `$${usd.toFixed(2)}`;

/** The first segment of a UUID-like id: "01a23b6e-…" → "01a23b6e". */
export const shortId = (id: string): string => id.split("-")[0]!.slice(0, 8);

/** "12s", "4m 05s", "2h 10m" for a duration in ms. */
export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}
