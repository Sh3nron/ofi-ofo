import * as React from "react"
import { TriangleAlert } from "lucide-react"
import { cn } from "@/lib/utils"
import { Button } from "@/components/button"

export interface SaveBarProps {
  /** Number of pending changes; the bar hides at zero. */
  changes: number
  /** Consequence in plain language, e.g. "Claude on laptop will no longer print." */
  message?: React.ReactNode
  onRevert: () => void
  onSave: () => void
  saving?: boolean
  disabled?: boolean
  saveLabel?: string
  revertLabel?: string
  className?: string
}

/**
 * Sticky bottom bar for an edited form. Reversible until saved; the message
 * spells out what the pending change will do before anyone commits it.
 */
export function SaveBar({
  changes,
  message,
  onRevert,
  onSave,
  saving = false,
  disabled = false,
  saveLabel = "Save Changes",
  revertLabel = "Revert",
  className,
}: SaveBarProps) {
  if (changes <= 0) return null

  return (
    <div
      className={cn(
        "savebar-panel sticky bottom-4 z-20 mt-5 flex flex-wrap items-center gap-3 rounded-full py-2.5 pr-3 pl-5",
        className
      )}
      role="region"
      aria-label="Unsaved changes"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2.5 text-small">
        <TriangleAlert className="size-4 flex-none text-warn-ink" aria-hidden />
        <p className="min-w-0">
          <span className="font-semibold text-ink">
            {changes} {changes === 1 ? "change" : "changes"}.
          </span>{" "}
          {message ? <span className="text-ink-2">{message}</span> : null}
        </p>
      </div>
      <div className="ml-auto flex items-center gap-2">
        <Button variant="outline" size="sm" onClick={onRevert} disabled={saving}>
          {revertLabel}
        </Button>
        <Button
          variant="primary"
          size="sm"
          onClick={onSave}
          loading={saving}
          disabled={disabled}
        >
          {saveLabel}
        </Button>
      </div>
    </div>
  )
}
