import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"

const pill = cva(
  "inline-flex items-center gap-1.5 rounded-full py-0.5 pr-2.5 pl-2 text-xs font-semibold whitespace-nowrap",
  {
    variants: {
      tone: {
        ok: "bg-ok-bg text-ok-ink",
        warn: "bg-warn-bg text-warn-ink",
        off: "bg-neutral-bg text-ink-2",
        bad: "bg-danger-bg text-danger-ink",
      },
    },
    defaultVariants: { tone: "off" },
  }
)

const dot = cva("size-[7px] flex-none rounded-full", {
  variants: {
    tone: {
      ok: "bg-ok",
      warn: "bg-warn",
      off: "bg-ink-3",
      bad: "bg-danger",
    },
  },
  defaultVariants: { tone: "off" },
})

export type StatusTone = NonNullable<VariantProps<typeof pill>["tone"]>

export interface StatusPillProps
  extends React.ComponentProps<"span">,
    VariantProps<typeof pill> {
  /** Always include the word: color never carries meaning alone. */
  children: React.ReactNode
  /** Hide the leading dot for a quieter pill. */
  dot?: boolean
}

export function StatusPill({
  tone,
  dot: showDot = true,
  className,
  children,
  ...props
}: StatusPillProps) {
  return (
    <span className={cn(pill({ tone }), className)} {...props}>
      {showDot ? (
        <span aria-hidden className={cn(dot({ tone }))} />
      ) : null}
      {children}
    </span>
  )
}
