import * as React from "react"
import {
  AlertTriangle,
  ChevronDown,
  CircleAlert,
  Info,
  ShieldCheck,
} from "lucide-react"
import { Card, CardHeader } from "@/components"
import { cn } from "@/lib/utils"

export function PaneHeading({ title, description }: { title: string; description: React.ReactNode }) {
  return (
    <div className="mb-4">
      <h2 className="text-title leading-tight font-[650] tracking-tight">{title}</h2>
      <p className="mt-1 max-w-2xl text-small text-ink-2">{description}</p>
    </div>
  )
}

export interface SectionCardProps {
  title: React.ReactNode
  description?: React.ReactNode
  actions?: React.ReactNode
  children: React.ReactNode
  className?: string
}

export function SectionCard({ title, description, actions, children, className }: SectionCardProps) {
  return (
    <Card className={cn("space-y-4", className)}>
      <CardHeader title={title} subtitle={description} actions={actions} />
      {children}
    </Card>
  )
}

type NoteTone = "info" | "warn" | "danger" | "ok"

const NOTE_STYLE: Record<NoteTone, string> = {
  info: "border-brand/30 bg-brand-soft text-ink",
  warn: "border-warn/30 bg-warn-bg text-warn-ink",
  danger: "border-danger/30 bg-danger-bg text-danger-ink",
  ok: "border-ok/30 bg-ok-bg text-ok-ink",
}

const NOTE_ICON: Record<NoteTone, typeof Info> = {
  info: Info,
  warn: AlertTriangle,
  danger: CircleAlert,
  ok: ShieldCheck,
}

export function Note({
  tone = "info",
  title,
  children,
  action,
  className,
  role,
}: {
  tone?: NoteTone
  title?: React.ReactNode
  children?: React.ReactNode
  action?: React.ReactNode
  className?: string
  role?: React.AriaRole
}) {
  const Icon = NOTE_ICON[tone]
  return (
    <div role={role} className={cn("flex items-start gap-2.5 rounded-xl border px-3.5 py-3 text-small", NOTE_STYLE[tone], className)}>
      <Icon className="mt-0.5 size-4 flex-none" aria-hidden />
      <div className="min-w-0 flex-1">
        {title ? <p className="font-semibold">{title}</p> : null}
        {children ? <div className={cn(title && "mt-0.5", "text-ink-2")}>{children}</div> : null}
      </div>
      {action ? <div className="flex-none">{action}</div> : null}
    </div>
  )
}

export function Disclosure({
  summary,
  children,
  defaultOpen = false,
  className,
}: {
  summary: string
  children: React.ReactNode
  defaultOpen?: boolean
  className?: string
}) {
  return (
    <details open={defaultOpen} className={cn("group rounded-2xl border border-line bg-surface-inset/40", className)}>
      <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-3 text-small font-semibold text-ink-2 transition-colors hover:text-ink [&::-webkit-details-marker]:hidden">
        <ChevronDown className="size-4 transition-transform group-open:rotate-180" aria-hidden />
        {summary}
      </summary>
      <div className="border-t border-line px-4 py-4">{children}</div>
    </details>
  )
}

export function SwitchControl({
  checked,
  onCheckedChange,
  label,
  disabled = false,
  className,
}: {
  checked: boolean
  onCheckedChange: (next: boolean) => void
  label: string
  disabled?: boolean
  className?: string
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        "relative inline-flex h-6 w-11 flex-none items-center rounded-full border transition-colors",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand",
        "disabled:cursor-not-allowed disabled:opacity-50",
        checked ? "border-transparent bg-brand" : "border-line-2 bg-surface-3",
        className
      )}
    >
      <span
        aria-hidden
        className={cn(
          "size-4 rounded-full shadow-sm transition-transform",
          checked ? "translate-x-6 bg-on-accent" : "translate-x-1 bg-ink-2"
        )}
      />
    </button>
  )
}
