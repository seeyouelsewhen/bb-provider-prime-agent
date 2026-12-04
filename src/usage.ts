import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { experimental_clampPercent as clampPercent, type ProviderUsage } from "@get-bb/plugin-sdk/provider-bridge";

const ANTHROPIC_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const ANTHROPIC_PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";
const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const FETCH_TIMEOUT_MS = 15_000;

const oauth = z.object({
  type: z.literal("oauth"),
  access: z.string().min(1),
  expires: z.number(),
  accountId: z.string().optional(),
});
const authFile = z.record(z.string(), z.object({ type: z.string() }).loose());
const anthropicWindow = z.object({ utilization: z.number().nullish(), resets_at: z.string().nullish() }).nullish();
const anthropicUsage = z
  .object({
    five_hour: anthropicWindow,
    seven_day: anthropicWindow,
    limits: z
      .array(
        z
          .object({
            kind: z.string(),
            percent: z.number().nullish(),
            resets_at: z.string().nullish(),
            scope: z.object({ model: z.object({ display_name: z.string().nullish() }).nullish() }).nullish(),
          })
          .loose()
          .nullable()
          .catch(null),
      )
      .nullish()
      .catch([]),
  })
  .loose();
const anthropicProfile = z
  .object({
    account: z.object({ uuid: z.string(), email: z.string().nullish() }).loose(),
    organization: z.object({ plan_display_name: z.string().nullish() }).loose().nullish(),
  })
  .loose();
const codexWindow = z
  .object({ used_percent: z.number(), reset_at: z.number().nullish(), limit_window_seconds: z.number().nullish() })
  .nullish();
const codexUsage = z
  .object({
    email: z.string().nullish(),
    plan_type: z.string().nullish(),
    rate_limit: z.object({ primary_window: codexWindow, secondary_window: codexWindow }).nullish(),
  })
  .loose();

export interface UsageWindow {
  kind: "five-hour" | "daily" | "weekly" | "custom";
  label: string;
  usedPercent: number;
  resetsAt: string | null;
  model: string | null;
}
export interface AccountUsage {
  accountKey: string;
  accountEmail: string | null;
  planLabel: string | null;
  windows: UsageWindow[];
}
type Credential = z.infer<typeof oauth>;
interface Account {
  id: string;
  label: string;
  collect: (credential: Credential) => Promise<AccountUsage>;
}

const isoOrNull = (value: string | number | null | undefined): string | null => {
  if (value == null) return null;
  const date = new Date(typeof value === "number" ? value * 1000 : value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

async function getJson(url: string, headers: Record<string, string>): Promise<unknown> {
  const response = await fetch(url, {
    headers: { accept: "application/json", ...headers },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (response.status === 401) throw new UsageAuthError();
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${new URL(url).pathname}`);
  return response.json();
}
class UsageAuthError extends Error {}

export function anthropicWindows(raw: unknown): UsageWindow[] {
  const data = anthropicUsage.parse(raw);
  const fixed = (
    [
      ["five_hour", "Current session", "five-hour"],
      ["seven_day", "Weekly limit", "weekly"],
    ] as const
  ).flatMap(([key, label, kind]) => {
    const window = data[key];
    return window?.utilization == null
      ? []
      : [
          {
            kind,
            label,
            usedPercent: clampPercent(window.utilization),
            resetsAt: isoOrNull(window.resets_at),
            model: null,
          },
        ];
  });
  const seen = new Set<string>();
  const scoped = (data.limits ?? []).flatMap((limit): UsageWindow[] => {
    const model = limit?.scope?.model?.display_name;
    if (limit?.kind !== "weekly_scoped" || !model || limit.percent == null || seen.has(model.toLowerCase())) return [];
    seen.add(model.toLowerCase());
    return [
      {
        kind: "weekly",
        label: model,
        usedPercent: clampPercent(limit.percent),
        resetsAt: isoOrNull(limit.resets_at),
        model: model.toLowerCase(),
      },
    ];
  });
  return [...fixed, ...scoped];
}

export function codexWindows(raw: unknown): UsageWindow[] {
  const data = codexUsage.parse(raw);
  const kinds: Record<number, UsageWindow["kind"]> = { 18_000: "five-hour", 86_400: "daily", 604_800: "weekly" };
  const window = (value: z.infer<typeof codexWindow>, fallback: string): UsageWindow[] => {
    if (!value) return [];
    const kind = kinds[value.limit_window_seconds ?? 0] ?? "custom";
    return [
      {
        kind,
        label: kind === "weekly" ? "Weekly limit" : fallback,
        usedPercent: clampPercent(value.used_percent),
        resetsAt: isoOrNull(value.reset_at),
        model: null,
      },
    ];
  };
  return [
    ...window(data.rate_limit?.primary_window, "Current session"),
    ...window(data.rate_limit?.secondary_window, "Weekly limit"),
  ];
}

const titleCase = (value: string | null | undefined): string | null =>
  value ? value.charAt(0).toUpperCase() + value.slice(1) : null;

const ACCOUNTS: Account[] = [
  {
    id: "anthropic",
    label: "Claude",
    async collect(credential) {
      const headers = {
        authorization: `Bearer ${credential.access}`,
        "anthropic-beta": "oauth-2025-04-20",
        "user-agent": "claude-cli/2.1.329",
        "x-app": "cli",
      };
      const [usage, profile] = await Promise.all([
        getJson(ANTHROPIC_USAGE_URL, headers),
        getJson(ANTHROPIC_PROFILE_URL, headers).then((raw) => anthropicProfile.parse(raw)),
      ]);
      return {
        accountKey: `anthropic:account:${profile.account.uuid}`,
        accountEmail: profile.account.email ?? null,
        planLabel: profile.organization?.plan_display_name ?? null,
        windows: anthropicWindows(usage),
      };
    },
  },
  {
    id: "openai-codex",
    label: "Codex",
    async collect(credential) {
      const headers = {
        authorization: `Bearer ${credential.access}`,
        ...(credential.accountId ? { "chatgpt-account-id": credential.accountId } : {}),
        originator: "bb",
        "user-agent": "bb-provider-prime",
      };
      const raw = await getJson(CODEX_USAGE_URL, headers);
      const data = codexUsage.parse(raw);
      return {
        accountKey: `openai:chatgpt:${credential.accountId ?? "unknown"}`,
        accountEmail: data.email ?? null,
        planLabel: titleCase(data.plan_type),
        windows: codexWindows(raw),
      };
    },
  },
];

/** Rate-limit windows of every OAuth account prime-agent is logged into, combined into one bb usage result; expired tokens are left for prime to refresh. */
export async function primeUsage(agentDir = join(homedir(), ".prime", "agent")): Promise<ProviderUsage> {
  let credentials: Record<string, unknown>;
  try {
    credentials = authFile.parse(JSON.parse(await readFile(join(agentDir, "auth.json"), "utf8")));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { status: "unauthenticated" }
      : { status: "error", message: "prime-agent auth.json is unreadable", accountEmail: null, planLabel: null };
  }
  const accounts = ACCOUNTS.flatMap((account) => {
    const parsed = oauth.safeParse(credentials[account.id]);
    return parsed.success ? [{ account, credential: parsed.data }] : [];
  });
  if (!accounts.length) return { status: "unauthenticated" };
  if (accounts.every(({ credential }) => credential.expires <= Date.now())) return { status: "expired" };
  const results = await Promise.all(
    accounts
      .filter(({ credential }) => credential.expires > Date.now())
      .map(async ({ account, credential }) => {
        try {
          return { account, usage: await account.collect(credential) };
        } catch (error) {
          return {
            account,
            error:
              error instanceof UsageAuthError
                ? `${account.label}: token rejected (HTTP 401)`
                : `${account.label}: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
      }),
  );
  const ok = results.flatMap((r) => (r.usage ? [r] : []));
  if (!ok.length)
    return { status: "error", message: results.map((r) => r.error).join("; "), accountEmail: null, planLabel: null };
  const emails = new Set(ok.map((r) => r.usage.accountEmail).filter((e): e is string => !!e));
  return {
    status: "ok",
    accountEmail: emails.size === 1 ? [...emails][0]! : null,
    planLabel: ok.map((r) => `${r.account.label} ${r.usage.planLabel ?? ""}`.trim()).join(" · "),
    accountKey: ok.length === 1 ? ok[0]!.usage.accountKey : `prime:${ok.map((r) => r.usage.accountKey).join("+")}`,
    windows: ok.flatMap((r) =>
      r.usage.windows.map((w) => ({ ...w, label: ok.length === 1 ? w.label : `${r.account.label}: ${w.label}` })),
    ),
  };
}
