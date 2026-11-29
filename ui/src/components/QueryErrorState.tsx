import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "../lib/utils";

export interface QueryErrorStateProps {
  error?: unknown;
  fallbackMessage?: string;
  onRetry?: () => void;
  retryLabel?: string;
  compact?: boolean;
  className?: string;
  extraAction?: ReactNode;
}

function formatErrorMessage(error: unknown, fallbackMessage: string): string {
  if (typeof error === "string" && error.trim()) return error;
  if (error instanceof Error && error.message.trim()) return error.message;
  if (
    error &&
    typeof error === "object" &&
    "message" in error &&
    typeof (error as { message?: unknown }).message === "string" &&
    (error as { message: string }).message.trim()
  ) {
    return (error as { message: string }).message;
  }
  return fallbackMessage;
}

export function QueryErrorState({
  error,
  fallbackMessage = "Failed to load data.",
  onRetry,
  retryLabel = "Retry",
  compact = false,
  className,
  extraAction,
}: QueryErrorStateProps) {
  const message = formatErrorMessage(error, fallbackMessage);

  return (
    <div
      role="alert"
      className={cn(
        "flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 text-destructive",
        compact ? "px-2.5 py-1.5 text-xs" : "px-4 py-3 text-sm",
        className,
      )}
    >
      <span className="min-w-0 break-words">{message}</span>
      {(onRetry || extraAction) && (
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {onRetry && (
            <Button type="button" variant="outline" size="sm" onClick={onRetry}>
              {retryLabel}
            </Button>
          )}
          {extraAction}
        </div>
      )}
    </div>
  );
}
