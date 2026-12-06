import * as React from "react"
import type { LucideIcon } from "lucide-react"
import { cva } from "class-variance-authority"
import { cn } from "@/lib/utils"

export interface TabItem<T extends string = string> {
  value: T
  label: React.ReactNode
  icon?: LucideIcon
  disabled?: boolean
}

const tab = cva(
  "-mb-px flex flex-none items-center gap-1.5 border-b-2 px-3.5 py-2.5 text-small font-semibold whitespace-nowrap transition-colors focus-visible:rounded-t-md focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand disabled:pointer-events-none disabled:opacity-40",
  {
    variants: {
      selected: {
        true: "border-brand text-ink",
        false: "border-transparent text-ink-2 hover:text-ink",
      },
    },
    defaultVariants: { selected: false },
  }
)

/** Stable id for a tab button, for `aria-controls`/`aria-labelledby` pairs. */
export function tabId(idBase: string, value: string): string {
  return `${idBase}-tab-${value}`
}

/** Stable id for the matching tab panel. */
export function tabPanelId(idBase: string, value: string): string {
  return `${idBase}-panel-${value}`
}

export interface TabsProps<T extends string = string>
  extends Omit<React.ComponentProps<"div">, "onChange"> {
  tabs: readonly TabItem<T>[]
  value: T
  onValueChange: (value: T) => void
  /** Required: names the tab list for screen readers. */
  "aria-label": string
  /** Prefix for tab and panel ids. Required for the panel association. */
  idBase: string
}

/**
 * The mockup's underlined tab list, following the ARIA tabs pattern: one
 * tab stop, arrow keys/Home/End move between tabs, and the active tab keeps
 * its panel id (`tabId`/`tabPanelId`).
 */
export function Tabs<T extends string = string>({
  tabs,
  value,
  onValueChange,
  idBase,
  className,
  "aria-label": ariaLabel,
  ...props
}: TabsProps<T>) {
  const refs = React.useRef<Array<HTMLButtonElement | null>>([])

  function focusTab(next: T) {
    const index = tabs.findIndex((entry) => entry.value === next)
    if (index >= 0) refs.current[index]?.focus()
  }

  function move(from: T, direction: 1 | -1) {
    const enabled = tabs.filter((entry) => !entry.disabled)
    if (enabled.length === 0) return
    const current = enabled.findIndex((entry) => entry.value === from)
    const next = enabled[(current + direction + enabled.length) % enabled.length]
    if (!next) return
    onValueChange(next.value)
    focusTab(next.value)
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      event.preventDefault()
      move(value, 1)
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      event.preventDefault()
      move(value, -1)
    } else if (event.key === "Home") {
      event.preventDefault()
      const first = tabs.find((entry) => !entry.disabled)
      if (first) {
        onValueChange(first.value)
        focusTab(first.value)
      }
    } else if (event.key === "End") {
      event.preventDefault()
      const last = [...tabs].reverse().find((entry) => !entry.disabled)
      if (last) {
        onValueChange(last.value)
        focusTab(last.value)
      }
    }
  }

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      aria-orientation="horizontal"
      onKeyDown={onKeyDown}
      className={cn(
        "flex max-w-full gap-1 overflow-x-auto border-b border-line",
        className
      )}
      {...props}
    >
      {tabs.map((entry, index) => {
        const selected = entry.value === value
        const Icon = entry.icon
        return (
          <button
            key={entry.value}
            ref={(node) => {
              refs.current[index] = node
            }}
            type="button"
            role="tab"
            id={tabId(idBase, entry.value)}
            aria-selected={selected}
            aria-controls={tabPanelId(idBase, entry.value)}
            aria-disabled={entry.disabled || undefined}
            tabIndex={selected ? 0 : -1}
            disabled={entry.disabled}
            onClick={() => onValueChange(entry.value)}
            className={tab({ selected })}
          >
            {Icon ? <Icon className="size-3.5" aria-hidden /> : null}
            {entry.label}
          </button>
        )
      })}
    </div>
  )
}

export interface TabPanelProps extends React.ComponentProps<"div"> {
  idBase: string
  value: string
  active: boolean
}

/** Panel wired to a `Tabs` entry; hidden when another tab is selected. */
export function TabPanel({
  idBase,
  value,
  active,
  className,
  children,
  ...props
}: TabPanelProps) {
  if (!active) return null
  return (
    <div
      role="tabpanel"
      id={tabPanelId(idBase, value)}
      aria-labelledby={tabId(idBase, value)}
      tabIndex={0}
      className={cn(
        "rounded-xl focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand",
        className
      )}
      {...props}
    >
      {children}
    </div>
  )
}
