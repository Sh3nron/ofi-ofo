import { Checkbox as CheckboxPrimitive } from "radix-ui"
import { Check, Minus } from "lucide-react"
import { cn } from "@/lib/utils"

export interface CheckboxProps {
  checked: boolean | "indeterminate"
  onCheckedChange: (checked: boolean) => void
  /** Accessible name when there is no visible label. */
  "aria-label"?: string
  disabled?: boolean
  className?: string
  id?: string
  name?: string
}

/**
 * 22px checkbox with an explicit mixed state (a minus sign, not just a
 * half-opacity check). Used by the Access device list and tool lists.
 */
export function Checkbox({
  checked,
  onCheckedChange,
  disabled,
  className,
  id,
  name,
  "aria-label": ariaLabel,
}: CheckboxProps) {
  return (
    <CheckboxPrimitive.Root
      id={id}
      name={name}
      checked={checked}
      disabled={disabled}
      aria-label={ariaLabel}
      onCheckedChange={(value) => onCheckedChange(value === true)}
      className={cn(
        "grid size-[22px] flex-none place-items-center rounded-[7px] border-[1.5px] border-ink-3 bg-transparent text-on-accent transition-colors",
        "focus-visible:border-brand focus-visible:ring-2 focus-visible:ring-brand/40 focus-visible:outline-none",
        "data-[state=checked]:border-brand data-[state=checked]:bg-brand",
        "data-[state=indeterminate]:border-brand data-[state=indeterminate]:bg-brand",
        "disabled:cursor-not-allowed disabled:opacity-50",
        className
      )}
    >
      <CheckboxPrimitive.Indicator className="grid place-items-center">
        {checked === "indeterminate" ? (
          <Minus className="size-3.5" strokeWidth={3} aria-hidden />
        ) : (
          <Check className="size-3.5" strokeWidth={3} aria-hidden />
        )}
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  )
}
