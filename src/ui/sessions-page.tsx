// The "Prime sessions" nav page: the top-level sessions of this machine's prime-agent daemon, to open in bb.
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { z } from "zod";
import { experimental_Icon as Icon, useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../../components/ui/alert-dialog";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "../../components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../components/ui/dropdown-menu";
import { cn } from "../../lib/utils";
import { AGENT_STATES } from "../agent-state.js";
import type { AppLineageRow, primeAppContract } from "../panel-contract.js";
import { money, relativeTime } from "./format.js";
import { ErrorCard, IconButton, SectionSkeleton, StatusDot, type Tone } from "./primitives.js";
import { outcome, renameAction, resumeCommand, stopOrDelete, type StopOrDelete } from "./row-actions.js";
import { folderName, planOpen } from "./open-target.js";
import { type Node, SECTION_TITLES, type Section, searchResults, sectionsOf, subagentsOf } from "./session-list.js";
import { useRead } from "./rpc.js";

/** bb keeps rows it read earlier, so a row from before a field existed must not crash the page: every field but the ids has a default, and a row without ids is dropped. */
const cachedRow = z.object({
  sessionId: z.string(),
  parentSessionId: z.string().nullable().default(null),
  isSubagent: z.boolean().default(false),
  model: z.object({ provider: z.string(), id: z.string() }).nullable().catch(null).default(null),
  thinking: z.string().nullable().default(null),
  attention: z.enum(["failed", "recovering", "parked"]).nullable().catch(null).default(null),
  workerId: z.string().nullable().default(null),
  childId: z.string().nullable().default(null),
  parentWorkerId: z.string().nullable().default(null),
  name: z.string().default(""),
  status: z.enum(AGENT_STATES).catch("inactive"),
  lifecycle: z.enum(["live", "archived"]).catch("live"),
  label: z.string().default(""),
  sessionFile: z.string().nullable().default(null),
  cwd: z.string().nullable().default(null),
  cost: z.number().nullable().default(null),
  ownCost: z.number().nullable().default(null),
  lastActivityAt: z.string().nullable().default(null),
  created: z.string().nullable().default(null),
  attached: z.boolean().default(false),
  heartbeats: z.object({ total: z.number(), active: z.number() }).default({ total: 0, active: 0 }),
  hostId: z.string(),
  threadId: z.string().nullable().default(null),
  project: z
    .object({ id: z.string(), name: z.string(), path: z.string(), exact: z.boolean() })
    .nullable()
    .default(null),
  homeLike: z.boolean().default(false),
});
export const readRows = (rows: readonly unknown[]): AppLineageRow[] =>
  rows.flatMap((row) => {
    const parsed = cachedRow.safeParse(row);
    return parsed.success ? [parsed.data] : [];
  });

/** The prime TUI's agents view: running is a pulsing green indicator, idle amber, inactive grey. */
const INDICATORS: Record<AppLineageRow["status"], { tone: Tone; pulse: boolean }> = {
  running: { tone: "success", pulse: true },
  idle: { tone: "warning", pulse: false },
  inactive: { tone: "neutral", pulse: false },
};
export const indicator = (status: AppLineageRow["status"], attention: AppLineageRow["attention"] = null) =>
  attention === "failed"
    ? { tone: "destructive" as const, pulse: false }
    : attention
      ? { tone: "warning" as const, pulse: false }
      : INDICATORS[status];
const ATTENTION_TEXT = { failed: "failed", recovering: "recovering", parked: "waiting for quota" } as const;

/** The TUI's heartbeat badge: `◷ N` per session, green while any job is active, amber when all are paused; nothing without jobs. */
export const heartbeatBadge = ({ total, active }: AppLineageRow["heartbeats"]) =>
  total > 0 ? { text: `◷ ${total}`, tone: active > 0 ? "text-success" : "text-warning" } : null;

const COLLAPSED_KEY = "prime-sessions:collapsed-sections";
/** The sections the user folded, kept for the browser session; Archived starts folded, so its rows are not drawn until it is opened. */
function useCollapsedSections(): [ReadonlySet<Section>, (next: Set<Section>) => void] {
  const [collapsed, setCollapsed] = useState<ReadonlySet<Section>>(() => {
    try {
      const stored = sessionStorage.getItem(COLLAPSED_KEY);
      return new Set(stored === null ? ["archived"] : (JSON.parse(stored) as Section[]));
    } catch {
      return new Set(["archived"]);
    }
  });
  return [
    collapsed,
    (next) => {
      setCollapsed(next);
      try {
        sessionStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]));
      } catch {
        // Storage can be unavailable; the fold then lasts only while the page is open.
      }
    },
  ];
}

/** Re-renders the page every 30 s so a relative time does not freeze between data changes. */
function useNow(ms = 30_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [ms]);
  return now;
}

const INDENT = ["pl-3", "pl-8", "pl-14", "pl-20", "pl-[104px]", "pl-32"];

interface Actions {
  open: (row: AppLineageRow, split?: boolean) => void;
  rename: (row: AppLineageRow) => void;
  stopOrDelete: (row: AppLineageRow, runningBelow: number) => void;
  /** The row that holds the keyboard focus; the first row when none does. */
  focusId: string | null;
  firstId: string | null;
  setFocusId: (id: string) => void;
  now: number;
  /** Rows of a search are one flat list, so each says when its session is archived. */
  searching: boolean;
}

/** The entries of a row's menu, drawn by the dropdown (the `…` button) and by the context menu (right-click) alike. */
function RowMenuItems({
  row,
  node,
  actions,
  Item,
  Separator,
}: {
  row: AppLineageRow;
  node: Node;
  actions: Actions;
  Item: typeof DropdownMenuItem;
  Separator: typeof DropdownMenuSeparator;
}) {
  const blocked = !row.threadId && !row.project?.exact;
  const stop = stopOrDelete(row, node.runningDescendants);
  const copy = (text: string, done: string) => void navigator.clipboard.writeText(text).then(() => toast.success(done));
  return (
    <>
      <Item onSelect={() => actions.open(row)}>{blocked ? "Open in bb…" : "Open in bb"}</Item>
      {row.threadId && <Item onSelect={() => actions.open(row, true)}>Open in split</Item>}
      <Separator />
      {(row.workerId || row.sessionFile) && <Item onSelect={() => actions.rename(row)}>Rename…</Item>}
      <Item onSelect={() => copy(row.sessionId, "Session id copied")}>Copy session id</Item>
      <Item onSelect={() => copy(resumeCommand(row), "Resume command copied")}>Copy resume command</Item>
      {row.cwd && <Item onSelect={() => copy(row.cwd!, "Folder path copied")}>Copy folder path</Item>}
      {stop && (
        <>
          <Separator />
          <Item
            variant="destructive"
            className="text-destructive"
            onSelect={() => actions.stopOrDelete(row, node.runningDescendants)}
          >
            {stop.label}
          </Item>
        </>
      )}
    </>
  );
}

function SessionRow({
  node,
  depth,
  expanded,
  toggle,
  actions,
}: {
  node: Node;
  depth: number;
  expanded: boolean;
  toggle: () => void;
  actions: Actions;
}) {
  const { row } = node;
  const { tone, pulse } = indicator(row.status, row.attention);
  const badge = heartbeatBadge(row.heartbeats);
  const hasChildren = node.children.length > 0;
  const [menu, setMenu] = useState(false);
  const blocked = !row.threadId && !row.project?.exact;
  const spent = row.cost ? money(row.cost) : null;
  const meta = [
    spent,
    row.status === "running" || !row.lastActivityAt ? null : relativeTime(row.lastActivityAt, actions.now),
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          role="treeitem"
          aria-level={depth + 1}
          aria-expanded={hasChildren ? expanded : undefined}
          tabIndex={(actions.focusId ?? actions.firstId) === row.sessionId ? 0 : -1}
          data-session-row
          onFocus={() => actions.setFocusId(row.sessionId)}
          title={
            blocked ? `${row.cwd ?? "This folder"} is not a bb project; opening asks which project to use` : undefined
          }
          onClick={(e) => {
            // A click inside a menu or dialog that this row renders bubbles through React, not through the page: only clicks on the row itself open it.
            if (e.currentTarget.contains(e.target as Element)) actions.open(row, e.metaKey || e.ctrlKey);
          }}
          onAuxClick={(e) => e.button === 1 && actions.open(row, true)}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget) return;
            const rows = [
              ...(e.currentTarget.closest("[data-session-list]")?.querySelectorAll<HTMLElement>("[data-session-row]") ??
                []),
            ];
            const at = rows.indexOf(e.currentTarget);
            const go = (to: number) => {
              e.preventDefault();
              rows[Math.max(0, Math.min(rows.length - 1, to))]?.focus();
            };
            if (e.key === "Enter") actions.open(row, e.metaKey || e.ctrlKey);
            else if (e.key === "ArrowDown") go(at + 1);
            else if (e.key === "ArrowUp") go(at - 1);
            else if (e.key === "Home") go(0);
            else if (e.key === "End") go(rows.length - 1);
            else if (e.key === "PageDown") go(at + 10);
            else if (e.key === "PageUp") go(at - 10);
            else if (e.key === "ArrowRight" && hasChildren && !expanded) toggle();
            else if (e.key === "ArrowLeft" && hasChildren && expanded) toggle();
            else if (e.key === "F10" && e.shiftKey) {
              e.preventDefault();
              setMenu(true);
            }
          }}
          className={cn(
            "group relative flex h-9 cursor-pointer items-center gap-2 pr-3 [&:not(:last-child)]:mb-px after:pointer-events-none after:absolute after:inset-x-0 after:-bottom-px after:h-px after:bg-border last:after:hidden hover:bg-sidebar-accent focus-visible:bg-sidebar-accent focus-visible:outline-none",
            INDENT[Math.min(depth, INDENT.length - 1)],
          )}
        >
          <span className="flex size-4 shrink-0 items-center justify-center">
            {hasChildren && (
              <button
                type="button"
                aria-label={expanded ? "Collapse subagents" : "Expand subagents"}
                className="flex size-4 items-center justify-center rounded-sm hover:bg-sidebar-accent"
                onClick={(e) => {
                  e.stopPropagation();
                  toggle();
                }}
              >
                <Icon name={expanded ? "ChevronDown" : "ChevronRight"} className="size-3 text-subtle-foreground" />
              </button>
            )}
          </span>
          <StatusDot tone={tone} pulse={pulse} />
          <span className="sr-only">{row.attention ? ATTENTION_TEXT[row.attention] : row.status}</span>
          {row.attention && (
            <span className="shrink-0 text-2xs text-subtle-foreground">{ATTENTION_TEXT[row.attention]}</span>
          )}
          <span className="min-w-0 flex-1 truncate text-sm font-medium" title={row.label}>
            {row.label}
          </span>
          {actions.searching && row.lifecycle === "archived" && (
            <span className="shrink-0 text-2xs text-subtle-foreground">archived</span>
          )}
          {row.attached && !row.threadId && (
            <span
              className="shrink-0 text-2xs text-subtle-foreground"
              title="Another client (the Prime TUI, say) is attached"
            >
              attached
            </span>
          )}
          {row.threadId && <span className="shrink-0 text-2xs text-subtle-foreground">in bb</span>}
          {badge && (
            <span className={cn("shrink-0 text-2xs tabular-nums", badge.tone)} title="Heartbeats">
              {badge.text}
            </span>
          )}
          {hasChildren && (
            <span className="shrink-0 text-2xs text-subtle-foreground">
              {node.descendants} {node.descendants === 1 ? "subagent" : "subagents"} ·{" "}
              <span className={node.runningDescendants ? "text-success" : undefined}>
                {node.runningDescendants} running
              </span>
            </span>
          )}
          {/* The meta text and the `…` button share one box; hovering only swaps which of the two is visible, so the row never changes size. */}
          <span className="relative flex h-6 min-w-12 shrink-0 items-center justify-end">
            <span
              className={cn(
                "text-2xs tabular-nums text-subtle-foreground group-hover:invisible group-focus-within:invisible",
                menu && "invisible",
              )}
            >
              {meta}
            </span>
            <DropdownMenu open={menu} onOpenChange={setMenu}>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={`Actions for ${row.label}`}
                  onClick={(e) => e.stopPropagation()}
                  className={cn(
                    "absolute right-0 flex size-6 items-center justify-center rounded-md text-subtle-foreground opacity-0 hover:bg-sidebar-accent group-hover:opacity-100 group-focus-within:opacity-100",
                    menu && "opacity-100",
                  )}
                >
                  <Icon name="MoreHorizontal" className="size-3.5" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
                <RowMenuItems
                  row={row}
                  node={node}
                  actions={actions}
                  Item={DropdownMenuItem}
                  Separator={DropdownMenuSeparator}
                />
              </DropdownMenuContent>
            </DropdownMenu>
          </span>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <RowMenuItems
          row={row}
          node={node}
          actions={actions}
          Item={ContextMenuItem as unknown as typeof DropdownMenuItem}
          Separator={ContextMenuSeparator as unknown as typeof DropdownMenuSeparator}
        />
      </ContextMenuContent>
    </ContextMenu>
  );
}

/** The choices for a session whose folder is no bb project: the nearest project that holds it, any other project, and the folder itself unless it is a home directory. */
function ProjectChoices({
  row,
  projects,
  onPick,
  onAdd,
}: {
  row: AppLineageRow;
  projects: { data?: { projectId: string; name: string; path: string }[]; loading: boolean };
  onPick: (projectId: string) => void;
  onAdd: () => void;
}) {
  const nearest = row.project;
  const others = (projects.data ?? []).filter((p) => p.projectId !== nearest?.id);
  return (
    <div className="max-h-72 space-y-2 overflow-y-auto">
      {nearest && (
        <Button
          type="button"
          variant="secondary"
          className="h-auto w-full justify-start py-2"
          onClick={() => onPick(nearest.id)}
        >
          Open in {nearest.name}
          <span className="ml-2 truncate text-2xs font-normal text-subtle-foreground">contains this folder</span>
        </Button>
      )}
      {others.length > 0 && <p className="text-2xs font-medium text-subtle-foreground">Open in project…</p>}
      {others.map((p) => (
        <Button
          key={p.projectId}
          type="button"
          variant="ghost"
          className="h-auto w-full justify-start py-1.5"
          onClick={() => onPick(p.projectId)}
        >
          {p.name}
          <span className="ml-2 truncate text-2xs font-normal text-subtle-foreground">{p.path}</span>
        </Button>
      ))}
      {projects.loading && !projects.data && <p className="text-xs text-subtle-foreground">Loading projects…</p>}
      {!row.homeLike && row.cwd && (
        <Button type="button" variant="outline" className="h-auto w-full justify-start py-2" onClick={onAdd}>
          Add {folderName(row.cwd)} as a bb project
        </Button>
      )}
    </div>
  );
}

function Tree({
  node,
  depth,
  expanded,
  toggle,
  actions,
}: {
  node: Node;
  depth: number;
  expanded: ReadonlySet<string>;
  toggle: (id: string) => void;
  actions: Actions;
}) {
  const open = expanded.has(node.row.sessionId);
  return (
    <>
      <SessionRow
        node={node}
        depth={depth}
        expanded={open}
        toggle={() => toggle(node.row.sessionId)}
        actions={actions}
      />
      {open &&
        subagentsOf(node).map((child) => (
          <Tree
            key={child.row.sessionId}
            node={child}
            depth={depth + 1}
            expanded={expanded}
            toggle={toggle}
            actions={actions}
          />
        ))}
    </>
  );
}

export function SessionsPage() {
  const rpc = useRpc<typeof primeAppContract>();
  const navigate = useBbNavigate();
  const now = useNow();
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [collapsed, setCollapsed] = useCollapsedSections();
  const [adding, setAdding] = useState<AppLineageRow | null>(null);
  const projects = useRead("bbProjects", { hostId: adding?.hostId ?? "" }, { enabled: adding !== null });
  const [confirming, setConfirming] = useState<{ row: AppLineageRow; stop: StopOrDelete } | null>(null);
  const [renaming, setRenaming] = useState<{ row: AppLineageRow; name: string } | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const opening = useRef(new Set<string>());
  const roster = useRead("roster", null);
  const rows = useMemo(() => readRows(roster.data?.sessions ?? []), [roster.data]);
  const searching = query.trim() !== "";
  const groups = useMemo(() => (searching ? [] : sectionsOf(rows)), [rows, searching]);
  const hits = useMemo(() => (searching ? searchResults(rows, query) : []), [rows, query, searching]);
  const toggle = <T,>(set: ReadonlySet<T>, setter: (next: Set<T>) => void, item: T) => {
    const next = new Set(set);
    if (!next.delete(item)) next.add(item);
    setter(next);
  };
  const launch = async (row: AppLineageRow, addProject: boolean, go = true, projectId?: string) => {
    if (opening.current.has(row.sessionId)) return;
    opening.current.add(row.sessionId);
    try {
      const { threadId } = await rpc.call("openInBb", {
        hostId: row.hostId,
        sessionId: row.sessionId,
        sessionFile: row.sessionFile!,
        cwd: row.cwd!,
        title: row.label,
        addProject,
        ...(projectId ? { projectId } : {}),
        ...(row.model ? { model: JSON.stringify([row.model.provider, row.model.id]) } : {}),
        ...(row.thinking ? { reasoningLevel: row.thinking } : {}),
      });
      if (go) navigate.toThread(threadId);
    } catch (e) {
      if (go)
        toast.error("Couldn't open the session in bb", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      opening.current.delete(row.sessionId);
    }
  };
  const firstId = (searching ? hits[0]?.sessionId : groups[0]?.nodes[0]?.row.sessionId) ?? null;
  const run = async (row: AppLineageRow, action: Parameters<typeof outcome>[0], label: string) => {
    try {
      const result = await rpc.call("sessionAction", { hostId: row.hostId, ...action });
      const { tone, text } = outcome(action, label, result);
      if (tone === "success") toast.success(text);
      else toast.warning(text);
      roster.reload();
    } catch (e) {
      toast.error("The daemon refused", { description: e instanceof Error ? e.message : String(e) });
    }
  };
  const decide = (row: AppLineageRow, stop: StopOrDelete) => {
    if (stop.unavailable) return void toast.warning("Can't do that now", { description: stop.unavailable });
    if (stop.confirm) setConfirming({ row, stop });
    else void run(row, stop.action, row.label);
  };
  const actions: Actions = {
    now,
    searching,
    focusId,
    firstId,
    setFocusId,
    rename: (row) => setRenaming({ row, name: row.name || row.label }),
    stopOrDelete: (row, runningBelow) => {
      const stop = stopOrDelete(row, runningBelow);
      if (stop) decide(row, stop);
    },
    open: (row, split) => {
      const plan = planOpen(row, rows);
      if (plan.kind === "unavailable") return void toast.error("Can't open this session", { description: plan.reason });
      if (plan.redirected)
        toast.info("Opening the session this subagent belongs to", {
          description: "bb shows a subagent inside its parent's thread.",
        });
      if (plan.kind === "thread") {
        navigate.toThread(plan.threadId, split ? { split: true } : undefined);
        // The server unarchives the thread when it was archived; the page does not wait for it.
        void launch(plan.row, false, false);
      } else if (plan.kind === "choose") setAdding(plan.row);
      else void launch(plan.row, false);
    },
  };
  const empty = searching ? !hits.length : !groups.length;
  return (
    <div
      data-session-list
      className="h-full overflow-y-auto p-4 md:p-5"
      onKeyDown={(e) => {
        const typing = e.target instanceof HTMLElement && /^(INPUT|TEXTAREA)$/.test(e.target.tagName);
        if (e.key === "/" && !typing && !e.metaKey && !e.ctrlKey) {
          e.preventDefault();
          searchInput.current?.focus();
        }
      }}
    >
      <div className="mx-auto w-full max-w-3xl space-y-4">
        <div className="flex items-center gap-2">
          <Input
            ref={searchInput}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setQuery("");
                e.currentTarget.blur();
              }
            }}
            aria-label="Search sessions"
            placeholder="Search sessions"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />

          <IconButton label="Refresh" icon="RotateCcw" onClick={roster.reload} spin={roster.loading} />
        </div>
        {roster.data?.errors.length ? (
          <p role="alert" className="rounded-lg border border-destructive/40 px-3 py-2 text-xs text-destructive">
            Could not read the Prime sessions of{" "}
            {roster.data.errors.map((e) => `${e.hostId} (${e.message})`).join(", ")}.
          </p>
        ) : null}
        {roster.error && !roster.data ? (
          <ErrorCard what="Prime sessions" onRetry={roster.reload} />
        ) : !roster.data ? (
          <SectionSkeleton />
        ) : empty ? (
          <div className="rounded-lg border border-dashed border-border px-5 py-8 text-center">
            <Icon name="ListTree" className="mx-auto size-5 text-subtle-foreground" />
            <p className="mt-2 text-sm font-semibold">{searching ? "No matching sessions" : "No Prime sessions"}</p>
            {!searching && (
              <p className="mt-1 text-xs text-muted-foreground">Start one from a bb thread or the Prime TUI.</p>
            )}
          </div>
        ) : searching ? (
          <div role="tree" className="overflow-hidden rounded-lg border border-border bg-card">
            {hits.map((row) => (
              <SessionRow
                key={row.sessionId}
                node={{ row, children: [], descendants: 0, runningDescendants: 0 }}
                depth={0}
                expanded={false}
                toggle={() => {}}
                actions={actions}
              />
            ))}
          </div>
        ) : (
          groups.map(({ section, nodes }) => (
            <section key={section} aria-label={SECTION_TITLES[section]} className="space-y-1.5">
              <button
                type="button"
                aria-expanded={!collapsed.has(section)}
                onClick={() => toggle(collapsed, setCollapsed, section)}
                className="flex items-center gap-1 text-2xs font-medium text-subtle-foreground"
              >
                <Icon name={collapsed.has(section) ? "ChevronRight" : "ChevronDown"} className="size-3" />
                {SECTION_TITLES[section]} · {nodes.length}
              </button>
              {!collapsed.has(section) && (
                <div role="tree" className="overflow-hidden rounded-lg border border-border bg-card">
                  {nodes.map((node) => (
                    <Tree
                      key={node.row.sessionId}
                      node={node}
                      depth={0}
                      expanded={expanded}
                      toggle={(id) => toggle(expanded, setExpanded, id)}
                      actions={actions}
                    />
                  ))}
                </div>
              )}
            </section>
          ))
        )}
      </div>
      <AlertDialog open={confirming !== null} onOpenChange={(open) => !open && setConfirming(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirming?.stop.confirm?.title}</AlertDialogTitle>
            <AlertDialogDescription>{confirming?.stop.confirm?.body}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => confirming && void run(confirming.row, confirming.stop.action, confirming.row.label)}
            >
              {confirming?.stop.confirm?.button}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={renaming !== null} onOpenChange={(open) => !open && setRenaming(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Rename session</AlertDialogTitle>
            <AlertDialogDescription>The name the Prime TUI and bb list this session by.</AlertDialogDescription>
          </AlertDialogHeader>
          <Input
            aria-label="Session name"
            value={renaming?.name ?? ""}
            onChange={(e) => renaming && setRenaming({ ...renaming, name: e.target.value })}
          />
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={!renaming?.name.trim()}
              onClick={() => {
                const action = renaming && renameAction(renaming.row, renaming.name.trim());
                if (renaming && action) void run(renaming.row, action, renaming.name.trim());
              }}
            >
              Rename
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={adding !== null} onOpenChange={(open) => !open && setAdding(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Open in which bb project?</AlertDialogTitle>
            <AlertDialogDescription>
              {adding?.cwd} is not a bb project. The thread lives in a bb project; the session keeps its own folder.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {adding && (
            <ProjectChoices
              row={adding}
              projects={projects}
              onPick={(projectId) => {
                const row = adding;
                setAdding(null);
                void launch(row, false, true, projectId);
              }}
              onAdd={() => {
                const row = adding;
                setAdding(null);
                void launch(row, true);
              }}
            />
          )}
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
