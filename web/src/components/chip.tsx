import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { Slot } from "radix-ui"
import { cn } from "@/lib/utils"

const chip = cva(
  "inline-flex items-center gap-1.5 rounded-full border px-3.5 py-2 text-small font-[550] whitespace-nowrap transition-colors",
  {
    variants: {
      appearance: {
        solid: "border-line bg-surface-2 text-ink",
        ghost: "border-transparent bg-transparent text-ink",
        selected: "border-transparent bg-ink text-background",
      },
      interactive: {
        true: "hover:border-line-2 hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand",
        false: "",
      },
      size: {
        sm: "px-2.5 py-1 text-caption",
        md: "px-3.5 py-2 text-small",
      },
    },
    compoundVariants: [
      {
        appearance: "selected",
        interactive: true,
        class: "hover:bg-ink/90",
      },
    ],
    defaultVariants: {
      appearance: "solid",
      interactive: false,
    },
  }
)

export interface ChipProps
  extends React.ComponentProps<"span">,
    VariantProps<typeof chip> {
  /** Styling only; does not change behaviour. */
  appearance?: "solid" | "ghost" | "selected"
  /** Render the child element (e.g. a Link) with chip styling. */
  asChild?: boolean
  /** When provided, the chip renders as a real button. */
  onClick?: React.MouseEventHandler<HTMLButtonElement>
}

/**
 * Pill-shaped secondary control. Static chips are spans; pass `onClick` to get
 * a real button, or `asChild` to style a Link.
 */
export function Chip({
  asChild = false,
  appearance = "solid",
  className,
  children,
  onClick,
  ...props
}: ChipProps) {
  const classes = cn(
    chip({ appearance, interactive: Boolean(onClick || asChild) }),
    className
  )

  if (asChild) {
    return (
      <Slot.Root className={classes} {...props}>
        {children}
      </Slot.Root>
    )
  }

  if (onClick) {
    return (
      <button type="button" className={classes} onClick={onClick}>
        {children}
      </button>
    )
  }

  return (
    <span className={classes} {...props}>
      {children}
    </span>
  )
}
