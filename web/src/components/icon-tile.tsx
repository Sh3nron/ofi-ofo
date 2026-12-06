import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import type { LucideIcon } from "lucide-react"
import { cn } from "@/lib/utils"

const tile = cva("grid flex-none place-items-center", {
  variants: {
    tone: {
      violet: "icon-tone-violet",
      cyan: "icon-tone-cyan",
      pink: "icon-tone-pink",
      amber: "icon-tone-amber",
      neutral: "icon-tone-neutral",
      ok: "icon-tone-ok",
      danger: "icon-tone-danger",
    },
    size: {
      sm: "size-9 rounded-xl",
      md: "size-11 rounded-xl",
      lg: "size-12 rounded-2xl",
    },
  },
  defaultVariants: {
    tone: "violet",
    size: "md",
  },
})

const glyph = cva("", {
  variants: {
    size: {
      sm: "size-4",
      md: "size-5",
      lg: "size-6",
    },
  },
  defaultVariants: { size: "md" },
})

export type IconTone = NonNullable<VariantProps<typeof tile>["tone"]>

export interface IconTileProps
  extends React.ComponentProps<"div">,
    VariantProps<typeof tile> {
  icon: LucideIcon
  /** Optional accessible name when the tile is not paired with text. */
  label?: string
}

/** Rounded icon container used in lists, device cards and sheets. */
export function IconTile({
  icon: Icon,
  tone,
  size,
  label,
  className,
  ...props
}: IconTileProps) {
  return (
    <div
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className={cn(tile({ tone, size }), className)}
      {...props}
    >
      <Icon className={glyph({ size })} aria-hidden />
    </div>
  )
}
