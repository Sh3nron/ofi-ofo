"use client"

import * as React from "react"
import { cn } from "@/lib/utils"
import { Switch as SwitchPrimitive } from "radix-ui"

/**
 * Low-level switch control. Radix sets `data-state="checked"`, so the thumb
 * and track are styled from that attribute (not the never-present
 * `data-checked`). Colours come from semantic tokens only.
 */
function Switch({
  className,
  size = "default",
  ...props
}: React.ComponentProps<typeof SwitchPrimitive.Root> & {
  size?: "sm" | "default"
}) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      data-size={size}
      className={cn(
        "peer group/switch relative inline-flex shrink-0 cursor-pointer items-center rounded-full border transition-colors outline-none",
        "after:absolute after:-inset-x-3 after:-inset-y-2",
        "focus-visible:ring-2 focus-visible:ring-brand/50 focus-visible:ring-offset-0",
        "aria-invalid:border-danger aria-invalid:ring-2 aria-invalid:ring-danger/25",
        "data-[state=checked]:border-transparent data-[state=checked]:bg-brand",
        "data-[state=unchecked]:border-line-2 data-[state=unchecked]:bg-surface-3",
        "data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50 disabled:cursor-not-allowed disabled:opacity-50",
        size === "sm" ? "h-5 w-9" : "h-6 w-11",
        className
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className={cn(
          "pointer-events-none block rounded-full shadow-sm ring-0 transition-transform",
          size === "sm" ? "size-3.5" : "size-4",
          size === "sm"
            ? "data-[state=checked]:translate-x-4 data-[state=unchecked]:translate-x-[3px]"
            : "data-[state=checked]:translate-x-5 data-[state=unchecked]:translate-x-1",
          "data-[state=checked]:bg-on-accent data-[state=unchecked]:bg-ink-2"
        )}
      />
    </SwitchPrimitive.Root>
  )
}

export { Switch }
