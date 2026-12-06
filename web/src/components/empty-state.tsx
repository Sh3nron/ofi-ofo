import type { ReactNode } from "react"
import type { LucideIcon } from "lucide-react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"
import { IconTile, type IconTone } from "@/components/icon-tile"

const empty = cva("flex flex-col items-center justify-center text-center", {
  variants: {
    compact: { true: "px-4 py-8", false: "px-6 py-14" },
  },
  defaultVariants: { compact: false },
})

export interface EmptyStateProps extends VariantProps<typeof empty> {
  icon: LucideIcon
  title: string
  /** What to do next; never leave a blank screen without a next step. */
  description?: ReactNode
  /** The next step: usually one primary Button. */
  action?: ReactNode
  /** A quieter second option, e.g. "Skip for Now". */
  secondaryAction?: ReactNode
  tone?: IconTone
  className?: string
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  secondaryAction,
  tone = "neutral",
  className,
  compact = false,
}: EmptyStateProps) {
  return (
    <div
      className={cn(empty({ compact }), className)}
    >
      <IconTile icon={icon} tone={tone} size={compact ? "md" : "lg"} />
      <h3 className="mt-4 text-[17px] font-[650] text-ink">{title}</h3>
      {description ? (
        <p className="mt-1.5 max-w-sm text-sm text-ink-2">{description}</p>
      ) : null}
      {action || secondaryAction ? (
        <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
          {action}
          {secondaryAction}
        </div>
      ) : null}
    </div>
  )
}
