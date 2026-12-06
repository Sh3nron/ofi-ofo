import * as React from "react"
import { Link } from "react-router"
import { cva, type VariantProps } from "class-variance-authority"
import { ChevronRight } from "lucide-react"
import { cn } from "@/lib/utils"

export interface ListGroupProps extends React.ComponentProps<"div"> {
  /** Optional accessible name, e.g. "Devices". */
  label?: string
}

/** Rounded, hairline-divided list container. Rows are not a table. */
export function ListGroup({ className, children, label, ...props }: ListGroupProps) {
  return (
    <div
      role={label ? "group" : undefined}
      aria-label={label}
      className={cn(
        "overflow-hidden rounded-3xl border border-line bg-card",
        className
      )}
      {...props}
    >
      {children}
    </div>
  )
}

const row = cva(
  "flex w-full items-center gap-3.5 border-t border-line px-4 py-3.5 text-left first:border-t-0 sm:px-5",
  {
    variants: {
      interactive: {
        true: "cursor-pointer transition-colors hover:bg-ink/3 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand",
        false: "",
      },
      selected: {
        true: "bg-brand-soft",
        false: "",
      },
      disabled: {
        true: "pointer-events-none opacity-50",
        false: "",
      },
    },
    defaultVariants: {
      interactive: false,
      selected: false,
      disabled: false,
    },
  }
)

export interface ListRowProps extends VariantProps<typeof row> {
  title: React.ReactNode
  subtitle?: React.ReactNode
  leading?: React.ReactNode
  trailing?: React.ReactNode
  /** Navigate to a route; renders a real link. */
  to?: string
  /** Run an action; renders a real button. */
  onClick?: () => void
  /** Show the disclosure chevron. Defaults to true when clickable. */
  chevron?: boolean
  className?: string
  /** Extra content under the title row, e.g. a summary sentence. */
  children?: React.ReactNode
  "aria-label"?: string
}

export function ListRow({
  title,
  subtitle,
  leading,
  trailing,
  to,
  onClick,
  chevron,
  selected = false,
  disabled = false,
  className,
  children,
  "aria-label": ariaLabel,
}: ListRowProps) {
  const clickable = Boolean(to || onClick)
  const showChevron = chevron ?? clickable
  const classes = cn(row({ interactive: clickable, selected, disabled }), className)

  const content = (
    <>
      {leading}
      <div className="min-w-0 flex-1">
        <div className="truncate font-[650] text-ink">{title}</div>
        {subtitle ? (
          <div className="truncate text-small text-ink-2">{subtitle}</div>
        ) : null}
        {children}
      </div>
      {trailing || showChevron ? (
        <div className="ml-auto flex flex-none items-center gap-3 text-small text-ink-2">
          {trailing}
          {showChevron ? (
            <ChevronRight className="size-4 text-ink-3" aria-hidden />
          ) : null}
        </div>
      ) : null}
    </>
  )

  if (to) {
    return (
      <Link
        to={to}
        className={classes}
        aria-label={ariaLabel}
        aria-current={selected ? "page" : undefined}
      >
        {content}
      </Link>
    )
  }

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        disabled={disabled ?? false}
        className={classes}
        aria-label={ariaLabel}
        aria-pressed={selected ? true : undefined}
      >
        {content}
      </button>
    )
  }

  return (
    <div className={classes} aria-label={ariaLabel}>
      {content}
    </div>
  )
}
