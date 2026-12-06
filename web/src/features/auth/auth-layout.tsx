import * as React from "react"
import { CircleAlert } from "lucide-react"
import { Brand } from "@/app/top-bar"
import { cn } from "@/lib/utils"

/** Shared frame for the two signed-out screens (setup and sign in). */
export function AuthLayout({
  title,
  description,
  children,
}: {
  title: string
  description?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <div className="grid min-h-screen place-items-center px-6 py-10">
      <div className="w-full max-w-md fade-in">
        <div className="rounded-3xl border border-line-2 bg-card p-8">
          <Brand />
          <h1 className="text-large-title mt-5 leading-tight font-bold tracking-title text-ink">
            {title}
          </h1>
          {description ? (
            <p className="mt-2 text-sm text-ink-2">{description}</p>
          ) : null}
          {children}
        </div>
      </div>
    </div>
  )
}

/** Inline form-level message. Field errors use the shared Field instead. */
export function FormError({
  children,
  className,
}: {
  children: React.ReactNode
  className?: string
}) {
  return (
    <div
      role="alert"
      className={cn(
        "mt-4 flex items-start gap-2 rounded-xl border border-danger/40 bg-danger-bg px-3.5 py-3 text-small text-danger-ink",
        className
      )}
    >
      <CircleAlert className="mt-0.5 size-4 flex-none" aria-hidden />
      <div className="min-w-0">{children}</div>
    </div>
  )
}
