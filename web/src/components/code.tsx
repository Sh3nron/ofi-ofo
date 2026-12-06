import * as React from "react"
import { Check, Copy } from "lucide-react"
import { cn } from "@/lib/utils"
import { Button, type ButtonVariant } from "@/components/button"

/**
 * Copy text with the async Clipboard API, falling back to a hidden textarea
 * (older browsers, or a page without clipboard permission). Shared by every
 * copy affordance in the console.
 */
export async function copyText(value: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value)
      return true
    }
  } catch {
    /* fall through to the legacy path */
  }
  try {
    const area = document.createElement("textarea")
    area.value = value
    area.setAttribute("readonly", "")
    area.className = "fixed left-0 top-0 opacity-0"
    document.body.append(area)
    area.select()
    const copied = document.execCommand("copy")
    area.remove()
    return copied
  } catch {
    return false
  }
}

export interface CopyFieldProps {
  value: string
  /** What to show instead of the full value (e.g. a masked key). */
  displayValue?: React.ReactNode
  /** Accessible label for the copy button, e.g. "Copy setup code". */
  label?: string
  /** Button text; defaults to "Copy". */
  copyLabel?: string
  /** Shared Button variant; use "primary" for a one-time secret. */
  copyVariant?: ButtonVariant
  className?: string
  onCopied?: () => void
}

/** Mono value with a copy button that confirms in place. */
export function CopyField({
  value,
  displayValue,
  label = "Copy",
  copyLabel = "Copy",
  copyVariant = "outline",
  className,
  onCopied,
}: CopyFieldProps) {
  const [copied, setCopied] = React.useState(false)

  async function onCopy() {
    if (await copyText(value)) {
      setCopied(true)
      onCopied?.()
      window.setTimeout(() => setCopied(false), 2000)
    }
  }

  return (
    <div
      className={cn(
        "flex min-h-12 items-center gap-3 rounded-xl border border-line bg-surface-inset py-2 pr-2 pl-4",
        className
      )}
    >
      <span className="mono min-w-0 flex-1 truncate text-ink">
        {displayValue ?? value}
      </span>
      <Button
        size="sm"
        variant={copyVariant}
        onClick={onCopy}
        aria-label={copied ? "Copied" : label}
        className="flex-none"
      >
        {copied ? (
          <Check className="size-4 text-ok-ink" aria-hidden />
        ) : (
          <Copy className="size-4" aria-hidden />
        )}
        <span aria-live="polite">{copied ? "Copied" : copyLabel}</span>
      </Button>
    </div>
  )
}

export interface CodeBlockProps {
  code: string
  /** Small caption above the block, e.g. "Claude Desktop config". */
  label?: React.ReactNode
  language?: string
  className?: string
  copyLabel?: string
}

/** Monospace block with a copy button; for configs and commands. */
export function CodeBlock({
  code,
  label,
  language,
  className,
  copyLabel = "Copy",
}: CodeBlockProps) {
  const [copied, setCopied] = React.useState(false)

  async function onCopy() {
    if (await copyText(code)) {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2000)
    }
  }

  return (
    <div className={cn("min-w-0", className)}>
      {label ? (
        <div className="mb-1.5 text-small font-semibold text-ink-2">{label}</div>
      ) : null}
      <div className="relative overflow-hidden rounded-xl border border-line bg-surface-inset">
        <Button
          size="sm"
          variant="outline"
          onClick={onCopy}
          aria-label={copied ? "Copied" : copyLabel}
          className="absolute top-2 right-2 z-10 bg-surface-2"
        >
          {copied ? (
            <Check className="size-3.5 text-ok-ink" aria-hidden />
          ) : (
            <Copy className="size-3.5" aria-hidden />
          )}
          <span aria-live="polite">{copied ? "Copied" : "Copy"}</span>
        </Button>
        <pre className="mono overflow-auto p-4 pr-24 text-ink-2">
          <code data-language={language}>{code}</code>
        </pre>
      </div>
    </div>
  )
}
