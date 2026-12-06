import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"
import {
  Popover as PopoverRoot,
  PopoverAnchor,
  PopoverContent as UiPopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"

const panel = cva(
  "popover-panel z-50 flex max-h-[min(70vh,560px)] max-w-[calc(100vw-2rem)] flex-col gap-3 overflow-y-auto rounded-3xl p-4 text-sm text-ink outline-none",
  {
    variants: {
      width: { sm: "w-64", md: "w-80", lg: "w-[400px]" },
    },
    defaultVariants: { width: "md" },
  }
)

export interface PopoverContentProps
  extends React.ComponentProps<typeof UiPopoverContent>,
    VariantProps<typeof panel> {}

/** Glass popover for the bell, filters and small menus. */
export function PopoverContent({
  className,
  width = "md",
  align = "end",
  sideOffset = 8,
  ...props
}: PopoverContentProps) {
  return (
    <UiPopoverContent
      align={align}
      sideOffset={sideOffset}
      className={cn(panel({ width }), className)}
      {...props}
    />
  )
}

export { PopoverRoot as Popover, PopoverAnchor, PopoverTrigger }
