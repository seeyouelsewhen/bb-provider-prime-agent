// The prime TUI's agents-view search (pa-tui agents_view_search.rs, fuzzy.rs): a query matches the session's name (the primary field), its durable id and its working directory, never its first message or transcript. Whitespace-separated tokens must all match; "quoted phrases" match contiguously; a token that is not contiguous in any field may match the name as an ordered subsequence. The `re:` mode of the TUI is not supported.

export interface SearchTargets {
  name: string;
  id: string;
  cwd: string;
}

type Token = { kind: "fuzzy" | "phrase"; value: string };
export type ParsedQuery = Token[];

/** The strict fuzzy ceiling above which a token counts as unmatched. */
const STRICT_FUZZY_MAX_TOKEN_SCORE = 25;
/** The worst token's tier decides a rank before any quality does; qualities stay inside one stride. */
export const TIER_STRIDE = 100_000;

export function parseSearchQuery(query: string): ParsedQuery {
  const trimmed = query.trim();
  const tokens: Token[] = [];
  let buffer = "";
  let inQuote = false;
  const push = (kind: Token["kind"]) => {
    const value = buffer.trim();
    buffer = "";
    if (value) tokens.push({ kind, value });
  };
  for (const ch of trimmed) {
    if (ch === '"') {
      push(inQuote ? "phrase" : "fuzzy");
      inQuote = !inQuote;
    } else if (!inQuote && /\s/.test(ch)) push("fuzzy");
    else buffer += ch;
  }
  // Unbalanced quotes fall back to plain whitespace tokens.
  if (inQuote)
    return trimmed
      .split(/\s+/)
      .filter(Boolean)
      .map((value) => ({ kind: "fuzzy", value }));
  push("fuzzy");
  return tokens;
}

const normalize = (text: string) => text.toLowerCase().split(/\s+/).filter(Boolean).join(" ");
const cwdBasename = (cwd: string) => cwd.replace(/\/+$/, "").split("/").pop() ?? "";

/** Ordered-subsequence match (TS matchQuery): consecutive matches and word boundaries score better, gaps worse. */
function matchQuery(query: string[], text: string[]): number | null {
  if (!query.length) return 0;
  if (query.length > text.length) return null;
  let queryIndex = 0;
  let score = 0;
  let lastMatch: number | null = null;
  let consecutive = 0;
  for (let i = 0; i < text.length; i++) {
    if (queryIndex < query.length && text[i] === query[queryIndex]) {
      const boundary = i === 0 || " \t-_./:".includes(text[i - 1]!);
      if (lastMatch !== null && lastMatch === i - 1) {
        consecutive++;
        score -= consecutive * 5;
      } else {
        consecutive = 0;
        if (lastMatch !== null) score += (i - lastMatch - 1) * 2;
      }
      if (boundary) score -= 10;
      score += i * 0.1;
      lastMatch = i;
      queryIndex++;
    }
  }
  if (queryIndex < query.length) return null;
  if (query.join("") === text.join("")) score -= 100;
  return score;
}

/** `letters+digits` swapped to `digits+letters` and back, for the second chance of a transposed token. */
function swappedGroups(query: string[]): string[] | null {
  const letters = query.filter((c) => /[a-z]/.test(c)).join("");
  const digits = query.filter((c) => /[0-9]/.test(c)).join("");
  if (!letters || !digits || letters.length + digits.length !== query.length) return null;
  return Array.from(/[a-z]/.test(query[0]!) ? digits + letters : letters + digits);
}

export function fuzzyMatch(query: string, text: string): number | null {
  const q = Array.from(query.toLowerCase());
  const t = Array.from(text.toLowerCase());
  const primary = matchQuery(q, t);
  if (primary !== null) return primary;
  const swapped = swappedGroups(q);
  const second = swapped && matchQuery(swapped, t);
  return second === null || second === undefined ? null : second + 5;
}

interface TokenMatch {
  tier: number;
  quality: number;
}

/** The name tiers: exact, prefix (shorter labels win), then substring (earlier wins). */
function labelScore(needle: string, rawName: string): TokenMatch | null {
  const name = normalize(rawName);
  if (!name) return null;
  if (name === needle) return { tier: 1, quality: 0 };
  if (name.startsWith(needle)) return { tier: 2, quality: name.length - needle.length };
  const found = name.indexOf(needle);
  return found === -1 ? null : { tier: 3, quality: found };
}

/** One contiguous token. The tiers: the pasted id, the name (exact > prefix > substring), the id (prefix, then fragment), the cwd basename, the cwd path. */
function contiguousScore(token: string, targets: SearchTargets): TokenMatch | null {
  const needle = normalize(token);
  if (!needle) return { tier: 0, quality: 0 };
  const id = normalize(targets.id);
  if (needle === id) return { tier: 0, quality: 0 };
  const name = labelScore(needle, targets.name);
  if (name) return name;
  const inId = id.indexOf(needle);
  if (inId !== -1) return { tier: inId === 0 ? 5 : 6, quality: inId };
  const inBase = normalize(cwdBasename(targets.cwd)).indexOf(needle);
  if (inBase !== -1) return { tier: 7, quality: inBase };
  const inCwd = normalize(targets.cwd).indexOf(needle);
  return inCwd === -1 ? null : { tier: 8, quality: inCwd };
}

function tokenScore(token: Token, targets: SearchTargets): TokenMatch | null {
  const contiguous = contiguousScore(token.value, targets);
  if (contiguous || token.kind === "phrase") return contiguous;
  const score = fuzzyMatch(token.value, targets.name);
  return score !== null && score <= STRICT_FUZZY_MAX_TOKEN_SCORE ? { tier: 4, quality: score } : null;
}

/** The record's score (lower ranks first), or null when the query does not match; its rank follows its worst token. */
export function scoreSearch(targets: SearchTargets, query: ParsedQuery): number | null {
  if (!query.length) return 0;
  let worstTier = 0;
  let quality = 0;
  for (const token of query) {
    const match = tokenScore(token, targets);
    if (!match) return null;
    worstTier = Math.max(worstTier, match.tier);
    quality += match.quality;
  }
  return worstTier * TIER_STRIDE + Math.min(Math.max(quality, 0), TIER_STRIDE - 1);
}
