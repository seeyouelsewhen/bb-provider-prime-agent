// Shared building blocks of the Prime pages: token-only Tailwind classes, bb's vendored components.
import { type ReactNode } from "react";
import { cn } from "../../lib/utils";
import { Button } from "../../components/ui/button";
import { Icon } from "../../components/ui/icon";

export type Tone = "success" | "warning" | "destructive" | "neutral";

const DOT: Record<Tone, string> = {
  success: "bg-success",
  warning: "bg-warning",
  destructive: "bg-destructive",
  neutral: "bg-muted-foreground/50",
};

export function StatusDot({ tone, pulse }: { tone: Tone; pulse?: boolean }) {
  return <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", DOT[tone], pulse && "animate-pulse")} />;
}

/** Rows of one card, divided. */
export function Rows({ children }: { children: ReactNode }) {
  return (
    <div role="list" className="divide-y divide-border rounded-lg border border-border bg-card px-4">
      {children}
    </div>
  );
}

/** A single quiet line inside a card. */

export function SectionSkeleton() {
  return (
    <div className="space-y-2 rounded-lg border border-border bg-card px-4 py-3" aria-hidden>
      <div className="h-3 w-1/3 animate-pulse rounded-md bg-surface-selected" />
      <div className="h-3 w-2/3 animate-pulse rounded-md bg-surface-selected" />
    </div>
  );
}

export function ErrorCard({ what, onRetry }: { what: string; onRetry?: () => void }) {
  return (
    <div
      role="alert"
      className="flex items-center justify-between gap-3 rounded-lg border border-destructive/20 bg-destructive/5 px-4 py-2.5 text-xs text-destructive-text"
    >
      <span className="min-w-0 truncate">Couldn&apos;t load {what}.</span>
      {onRetry && (
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}

/** A section that throws removes only itself: the rest of the tab keeps working. */

export function IconButton({
  label,
  icon,
  onClick,
  disabled,
  spin,
}: {
  label: string;
  icon: string;
  onClick?: () => void;
  disabled?: boolean;
  spin?: boolean;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className="size-6"
      aria-label={label}
      onClick={onClick}
      disabled={disabled}
    >
      <Icon name={icon} className={cn("size-3.5", spin && "animate-spin")} />
    </Button>
  );
}
