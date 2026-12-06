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
  "group/row flex w-full items-center gap-2.5 border-t border-line first:border-t-0",
  {
    variants: {
      interactive: {
        true: "transition-colors hover:bg-ink/3",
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
      separated: {
        true: "",
        false: "border-t-0",
      },
    },
    defaultVariants: {
      interactive: false,
      selected: false,
      disabled: false,
      separated: true,
    },
  }
)

export interface ListRowProps
  extends Omit<VariantProps<typeof row>, "dense"> {
  title: React.ReactNode
  subtitle?: React.ReactNode
  /** Decorative leading content inside the row target (an IconTile). */
  leading?: React.ReactNode
  /**
   * A control that must not be nested inside the row target, such as a
   * Checkbox. Rendered as a sibling before the clickable content.
   */
  leadingControl?: React.ReactNode
  /** Passive trailing content inside the row target (status, meta). */
  trailing?: React.ReactNode
  /**
   * Interactive trailing content (Restore, Delete, a disclosure button).
   * Rendered as a sibling after the row target, never inside a button/link.
   */
  actions?: React.ReactNode
  /** Navigate to a route; renders a real link as the row target. */
  to?: string
  /** Run an action; renders a real button as the row target. */
  onClick?: () => void
  /** Show the disclosure chevron. Defaults to true when clickable. */
  chevron?: boolean
  /** Tighter rows for checklists inside a card. */
  dense?: boolean
  /** Set on expandable rows instead of naming "Show/Hide" in every label. */
  "aria-expanded"?: boolean
  className?: string
  /** Extra content under the title row, e.g. a summary sentence. */
  children?: React.ReactNode
  "aria-label"?: string
}

/**
 * One row in a list. The clickable target is a real link or button; a
 * leading control and trailing actions stay outside it, so a checkbox or a
 * Restore button is never nested in another interactive element.
 */
export function ListRow({
  title,
  subtitle,
  leading,
  leadingControl,
  trailing,
  actions,
  to,
  onClick,
  chevron,
  selected = false,
  disabled = false,
  separated = true,
  dense = false,
  className,
  children,
  "aria-expanded": ariaExpanded,
  "aria-label": ariaLabel,
}: ListRowProps) {
  const clickable = Boolean(to || onClick)
  const showChevron = chevron ?? clickable
  const classes = cn(
    row({ interactive: clickable, selected, disabled, separated }),
    className
  )
  const padX = dense ? "px-3" : "px-4 sm:px-5"
  const padY = dense ? "py-2" : "py-3.5"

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

  const targetClass = cn(
    "flex min-w-0 flex-1 items-center gap-3.5 text-left",
    padY,
    leadingControl ? "pl-0" : padX,
    actions ? "pr-0" : padX,
    clickable &&
      "rounded-lg focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand"
  )

  let target: React.ReactNode
  if (to) {
    target = (
      <Link
        to={to}
        className={targetClass}
        aria-label={ariaLabel}
        aria-current={selected ? "page" : undefined}
        aria-expanded={ariaExpanded}
      >
        {content}
      </Link>
    )
  } else if (onClick) {
    target = (
      <button
        type="button"
        onClick={onClick}
        disabled={disabled ?? false}
        className={targetClass}
        aria-label={ariaLabel}
        aria-expanded={ariaExpanded}
      >
        {content}
      </button>
    )
  } else {
    target = (
      <div className={targetClass} aria-label={ariaLabel}>
        {content}
      </div>
    )
  }

  return (
    <div className={classes}>
      {leadingControl ? (
        <span
          className={cn(
            "flex flex-none items-center",
            dense ? "pl-3" : "pl-4 sm:pl-5"
          )}
        >
          {leadingControl}
        </span>
      ) : null}
      {target}
      {actions ? (
        <span
          className={cn(
            "flex flex-none flex-wrap items-center justify-end gap-2",
            dense ? "pr-3" : "pr-4 sm:pr-5"
          )}
        >
          {actions}
        </span>
      ) : null}
    </div>
  )
}
