/**
 * bb's composer shows a trailing "(...)" of a model name as a badge, and the narrow composer shows only that badge: the daemon's
 * "Claude Haiku 4.5 (latest)" read as "latest". Claude Code and Codex name models "<family> <version>", so the alias marker goes;
 * a dated sibling that would then share the name keeps its date, without parentheses.
 */
export function modelDisplayNames(models: { id: string; name: string; provider: string }[]): string[] {
  const plain = (name: string) => name.replace(/\s*\(latest\)\s*$/i, "");
  const taken = new Set(
    models.filter((m) => plain(m.name) !== m.name).map((m) => `${m.provider}\u0000${plain(m.name)}`),
  );
  return models.map((m) => {
    const name = plain(m.name);
    if (name !== m.name) return name;
    const date = /-(\d{8})$/.exec(m.id)?.[1];
    return taken.has(`${m.provider}\u0000${name}`) && date ? `${name} ${date}` : name;
  });
}

const tokens = (n: number): string => (n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : `${Math.round(n / 1000)}k`);
const price = (usd: number): string => `$${+usd.toFixed(2)}`;

/** One line under a model in bb's picker: its provider, context window, price per million input/output tokens and image support. */
export function modelDescription(m: {
  provider: string;
  input?: string[];
  cost?: { input: number; output: number };
  contextWindow?: number;
}): string {
  return [
    m.provider,
    m.contextWindow ? `${tokens(m.contextWindow)} context` : null,
    m.cost && (m.cost.input || m.cost.output) ? `${price(m.cost.input)}/${price(m.cost.output)} per Mtok` : null,
    m.input?.includes("image") ? "images" : null,
  ]
    .filter(Boolean)
    .join(" · ");
}
