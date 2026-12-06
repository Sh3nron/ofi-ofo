import * as React from "react"
import { cn } from "@/lib/utils"
import {
  AlertDialog as AlertDialogRoot,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/button"

export interface ConfirmDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  /** What will happen, in plain language. */
  message: React.ReactNode
  /** The specific verb: "Revoke", "Remove Device", "Stop Remote Access". */
  confirmLabel: string
  cancelLabel?: string
  /** Destructive styling for irreversible actions. */
  destructive?: boolean
  onConfirm: () => void
  loading?: boolean
  icon?: React.ReactNode
  className?: string
}

/**
 * Uncommon destructive confirmation only. Common reversible actions use a
 * toast with Undo instead. Cancel is always present; the action names the verb.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  message,
  confirmLabel,
  cancelLabel = "Cancel",
  destructive = true,
  onConfirm,
  loading = false,
  icon,
  className,
}: ConfirmDialogProps) {
  return (
    <AlertDialogRoot open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent
        className={cn(
          "popover-panel w-[calc(100%-2rem)] max-w-[400px] gap-0 rounded-3xl p-6 text-center text-ink",
          className
        )}
      >
        <AlertDialogHeader className="items-center gap-0 text-center sm:text-center">
          {icon ? <div className="mb-3">{icon}</div> : null}
          <AlertDialogTitle className="text-center text-[17px] font-[650] text-ink">
            {title}
          </AlertDialogTitle>
          <AlertDialogDescription className="mt-2 text-center text-sm text-ink-2">
            {message}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className="mt-5 flex-row gap-2.5 sm:justify-stretch">
          <AlertDialogCancel asChild>
            <Button variant="outline" className="flex-1">
              {cancelLabel}
            </Button>
          </AlertDialogCancel>
          <Button
            variant={destructive ? "danger-fill" : "primary"}
            className="flex-1"
            loading={loading}
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialogRoot>
  )
}
