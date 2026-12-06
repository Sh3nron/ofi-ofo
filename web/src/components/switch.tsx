import * as React from "react"
import { cn } from "@/lib/utils"
import { Switch as SwitchPrimitive } from "@/components/ui/switch"

export interface SwitchProps {
  checked: boolean
  onCheckedChange: (checked: boolean) => void
  /** Visible label. When set, renders a settings row with the control trailing. */
  label?: React.ReactNode
  /** One plain-language line under the label. */
  description?: React.ReactNode
  /** Accessible name when there is no visible label. */
  "aria-label"?: string
  id?: string
  name?: string
  disabled?: boolean
  size?: "sm" | "default"
  className?: string
}

/**
 * Settings switch. With a `label`, renders a full row (label + description on
 * the left, control on the right) so the whole setting reads as one control.
 * Without a label it is a bare control for compact rows; pass `aria-label`.
 */
export function Switch({
  checked,
  onCheckedChange,
  label,
  description,
  id,
  name,
  disabled = false,
  size = "default",
  className,
  "aria-label": ariaLabel,
}: SwitchProps) {
  const generatedId = React.useId()
  const switchId = id ?? generatedId
  const descriptionId = description ? `${switchId}-description` : undefined

  const control = (
    <SwitchPrimitive
      id={switchId}
      name={name}
      checked={checked}
      disabled={disabled}
      size={size}
      onCheckedChange={onCheckedChange}
      aria-label={label ? undefined : ariaLabel}
      aria-describedby={descriptionId}
      className="flex-none"
    />
  )

  if (!label) {
    return <span className={cn("inline-flex", className)}>{control}</span>
  }

  return (
    <div
      className={cn(
        "flex items-start justify-between gap-4",
        className
      )}
    >
      <div className="min-w-0">
        <label
          htmlFor={switchId}
          className="block cursor-pointer text-small font-semibold text-ink"
        >
          {label}
        </label>
        {description ? (
          <p id={descriptionId} className="mt-0.5 text-caption text-ink-2">
            {description}
          </p>
        ) : null}
      </div>
      <span className="flex-none pt-0.5">{control}</span>
    </div>
  )
}
