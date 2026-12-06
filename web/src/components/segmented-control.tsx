import * as React from "react"
import type { LucideIcon } from "lucide-react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"

export interface SegmentedOption<T extends string = string> {
  value: T
  label: React.ReactNode
  icon?: LucideIcon
  disabled?: boolean
}

const group = cva("inline-flex max-w-full overflow-x-auto rounded-full border border-line bg-surface-2 p-1", {
  variants: {
    block: { true: "flex w-full", false: "" },
  },
  defaultVariants: { block: false },
})

const segment = cva(
  "inline-flex items-center justify-center gap-1.5 rounded-full font-semibold whitespace-nowrap transition-colors disabled:pointer-events-none disabled:opacity-40",
  {
    variants: {
      size: {
        sm: "px-3 py-1.5 text-xs",
        md: "px-3.5 py-1.5 text-small",
      },
      selected: {
        true: "bg-ink text-background shadow-sm",
        false: "text-ink-2 hover:bg-ink/5 hover:text-ink",
      },
      block: { true: "flex-1", false: "" },
    },
    defaultVariants: { size: "md", selected: false, block: false },
  }
)

export interface SegmentedControlProps<T extends string = string>
  extends Omit<React.ComponentProps<"div">, "onChange">,
    Pick<VariantProps<typeof segment>, "size" | "block"> {
  options: readonly SegmentedOption<T>[]
  value: T
  onValueChange: (value: T) => void
  /** Required: names the group for screen readers. */
  "aria-label": string
}

/**
 * Accessible radiogroup styled as a pill segment control. Arrow keys move the
 * selection, as a native radio group would.
 */
export function SegmentedControl<T extends string = string>({
  options,
  value,
  onValueChange,
  size = "md",
  block = false,
  className,
  "aria-label": ariaLabel,
  ...props
}: SegmentedControlProps<T>) {
  const refs = React.useRef<(HTMLButtonElement | null)[]>([])

  function move(direction: 1 | -1) {
    const enabled = options.filter((option) => !option.disabled)
    if (enabled.length === 0) return
    const currentIndex = enabled.findIndex((option) => option.value === value)
    const next = enabled[(currentIndex + direction + enabled.length) % enabled.length]
    if (!next) return
    onValueChange(next.value)
    const nextIndex = options.findIndex((option) => option.value === next.value)
    refs.current[nextIndex]?.focus()
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      event.preventDefault()
      move(1)
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      event.preventDefault()
      move(-1)
    } else if (event.key === "Home") {
      event.preventDefault()
      const first = options.find((option) => !option.disabled)
      if (first) onValueChange(first.value)
    } else if (event.key === "End") {
      event.preventDefault()
      const last = [...options].reverse().find((option) => !option.disabled)
      if (last) onValueChange(last.value)
    }
  }

  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      onKeyDown={onKeyDown}
      className={cn(group({ block }), className)}
      {...props}
    >
      {options.map((option, index) => {
        const Icon = option.icon
        const selected = option.value === value
        return (
          <button
            key={option.value}
            ref={(node) => {
              refs.current[index] = node
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={option.disabled}
            tabIndex={selected ? 0 : -1}
            onClick={() => onValueChange(option.value)}
            className={segment({ size, selected, block })}
          >
            {Icon ? <Icon className="size-3.5" aria-hidden /> : null}
            {option.label}
          </button>
        )
      })}
    </div>
  )
}
