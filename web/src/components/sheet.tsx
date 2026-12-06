import * as React from "react"
import { ArrowLeft, X } from "lucide-react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog"
import { Button } from "@/components/button"

export interface SheetProps extends VariantProps<typeof panel> {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  /** One line explaining the step, centered under the title. */
  description?: React.ReactNode
  /** Total number of steps; renders the mockup's thin step indicator. */
  steps?: number
  /** 1-based current step. */
  currentStep?: number
  /** Left header control. `back` shows an arrow, `cancel` shows "Cancel". */
  leading?: "cancel" | "back" | "none"
  onBack?: () => void
  /** Right header control label, e.g. "Next" or "Done". Omit to hide. */
  doneLabel?: string
  onDone?: () => void
  doneDisabled?: boolean
  doneLoading?: boolean
  /** Replace the default Cancel/Back left control. */
  leadingSlot?: React.ReactNode
  /** Replace the default trailing control. */
  trailingSlot?: React.ReactNode
  /**
   * Action row at the bottom of the sheet. With `stickyFooter` the body
   * scrolls independently, so the primary action stays visible with long
   * content (15 devices, a long form).
   */
  footer?: React.ReactNode
  /** Pin `footer` under the scrolling body instead of after it. */
  stickyFooter?: boolean
  children: React.ReactNode
  className?: string
}

const panel = cva(
  "sheet-panel flex max-h-[calc(100dvh-3rem)] w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden rounded-3xl p-6 text-ink sm:p-7",
  {
    variants: {
      size: {
        sm: "sm:max-w-[460px]",
        md: "sm:max-w-[620px]",
        lg: "sm:max-w-[760px]",
      },
    },
    defaultVariants: { size: "md" },
  }
)

/**
 * Centered modal sheet, one at a time. Header is Cancel/Back · title · Done,
 * with an optional step indicator — the New Agent flow's shell. The body
 * always scrolls inside the panel; `stickyFooter` keeps the primary action in
 * view while it does.
 */
export function Sheet({
  open,
  onOpenChange,
  title,
  description,
  steps,
  currentStep = 1,
  leading = "cancel",
  onBack,
  doneLabel,
  onDone,
  doneDisabled = false,
  doneLoading = false,
  leadingSlot,
  trailingSlot,
  footer,
  stickyFooter = false,
  size = "md",
  children,
  className,
}: SheetProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className={cn(panel({ size }), className)}
      >
        <div className="flex-none">
          <div className="mb-1.5 grid grid-cols-[1fr_auto_1fr] items-center gap-2">
            <div className="justify-self-start">
              {leadingSlot ?? (
                leading === "back" ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={onBack}
                    className="-ml-2 px-2 text-brand-2"
                  >
                    <ArrowLeft className="size-4" aria-hidden />
                    Back
                  </Button>
                ) : leading === "cancel" ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => onOpenChange(false)}
                    className="-ml-2 px-2 text-brand-2"
                  >
                    Cancel
                  </Button>
                ) : null
              )}
            </div>
            <DialogTitle className="text-center text-[17px] font-[650] text-ink">
              {title}
            </DialogTitle>
            <div className="justify-self-end">
              {trailingSlot ??
                (doneLabel && onDone ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={onDone}
                    disabled={doneDisabled}
                    loading={doneLoading}
                    className="-mr-2 px-2 text-brand-2"
                  >
                    {doneLabel}
                  </Button>
                ) : null)}
            </div>
          </div>

          {description ? (
            <DialogDescription className="text-center text-caption text-ink-2">
              {description}
            </DialogDescription>
          ) : null}

          {steps && steps > 1 ? (
            <div
              className="mx-auto mt-2 mb-5 flex gap-1.5"
              role="progressbar"
              aria-valuemin={1}
              aria-valuemax={steps}
              aria-valuenow={currentStep}
              aria-label={`Step ${currentStep} of ${steps}`}
            >
              {Array.from({ length: steps }, (_, index) => (
                <span
                  key={index}
                  aria-hidden
                  className={cn(
                    "h-1 w-6 rounded-full",
                    index < currentStep ? "bg-brand" : "bg-ink/15"
                  )}
                />
              ))}
            </div>
          ) : (
            <div className="mb-4" />
          )}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pr-1">
          {children}
          {footer && !stickyFooter ? (
            <div className="mt-6">{footer}</div>
          ) : null}
        </div>

        {footer && stickyFooter ? (
          <div className="mt-4 flex-none border-t border-line pt-4">
            {footer}
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

export interface SheetActionsProps {
  children: React.ReactNode
  className?: string
}

/**
 * Sticky action row for forms inside a Sheet body (Add Device). The button
 * stays reachable while the long form scrolls behind it.
 */
export function SheetActions({ children, className }: SheetActionsProps) {
  return (
    <div
      className={cn(
        "sticky bottom-0 z-10 -mx-1 mt-2 bg-glass-strong px-1 pt-2 pb-1",
        className
      )}
    >
      {children}
    </div>
  )
}

export interface SheetCloseButtonProps {
  onClick: () => void
}

/** Explicit close control for sheets that hide the default X. */
export function SheetCloseButton({ onClick }: SheetCloseButtonProps) {
  return (
    <Button
      variant="ghost"
      size="icon"
      onClick={onClick}
      aria-label="Close"
      className="absolute top-4 right-4"
    >
      <X className="size-4" aria-hidden />
    </Button>
  )
}
