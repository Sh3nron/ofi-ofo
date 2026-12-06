import { Toaster as SonnerToaster, toast } from "sonner"
import type { ReactNode } from "react"

/** Bottom-center glass toasts. Errors and Undo toasts never auto-dismiss. */
export function AppToaster() {
  return (
    <SonnerToaster
      className="toaster"
      position="bottom-center"
      theme="system"
      closeButton
      visibleToasts={4}
      gap={10}
      toastOptions={{
        duration: 4000,
        classNames: {
          toast:
            "!rounded-full !border !border-line-2 !bg-glass-strong !px-4 !py-3 !text-ink !shadow-xl !backdrop-blur-2xl",
          title: "!text-ink !font-semibold",
          description: "!text-ink-2 !text-caption",
          actionButton:
            "!rounded-full !bg-ink !px-3 !py-1 !font-semibold !text-background",
          cancelButton:
            "!rounded-full !border !border-line-2 !bg-transparent !text-ink",
          closeButton: "!border-line !bg-surface-2 !text-ink",
          success: "!text-ok-ink",
          error: "!text-danger-ink",
          warning: "!text-warn-ink",
          info: "!text-ink",
        },
      }}
    />
  )
}

export interface UndoOptions {
  label?: string
  description?: ReactNode
  /** Runs when the person chooses Undo. */
  onUndo: () => void | Promise<void>
}

/**
 * Reversible action: no alert, a toast with Undo instead. Stays until
 * dismissed because it holds a time-sensitive action.
 */
export function toastUndo(message: string, { label = "Undo", description, onUndo }: UndoOptions) {
  toast(message, {
    description,
    duration: Number.POSITIVE_INFINITY,
    action: {
      label,
      onClick: () => {
        void onUndo()
      },
    },
  })
}

export function toastSuccess(message: string, description?: ReactNode) {
  toast.success(message, { description, duration: 4000 })
}

/** Errors explain how to fix the problem and stay until dismissed. */
export function toastError(message: string, description?: ReactNode) {
  toast.error(message, {
    description,
    duration: Number.POSITIVE_INFINITY,
    closeButton: true,
  })
}

export function toastInfo(message: string, description?: ReactNode) {
  toast(message, { description, duration: 4000 })
}

export { toast }
