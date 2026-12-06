import * as React from "react"
import { Link } from "react-router"
import { ArrowLeft } from "lucide-react"
import { cn } from "@/lib/utils"

export interface PageHeaderProps extends Omit<React.ComponentProps<"header">, "title"> {
  title: React.ReactNode
  subtitle?: React.ReactNode
  /** Back link, rendered above the title. */
  back?: { to: string; label: string }
  /** Trailing toolbar: the one prominent action goes last. */
  actions?: React.ReactNode
  /** Optional icon tile beside the title. */
  leading?: React.ReactNode
}

export function PageHeader({
  title,
  subtitle,
  back,
  actions,
  leading,
  className,
  children,
  ...props
}: PageHeaderProps) {
  return (
    <header
      className={cn(
        "mb-5 flex flex-wrap items-end gap-4 pt-1",
        className
      )}
      {...props}
    >
      <div className="min-w-0 flex-1">
        {back ? (
          <Link
            to={back.to}
            className="mb-1.5 inline-flex items-center gap-1 text-[13px] font-medium text-ink-2 transition-colors hover:text-ink"
          >
            <ArrowLeft className="size-3.5" aria-hidden />
            {back.label}
          </Link>
        ) : null}
        <div className="flex items-center gap-3.5">
          {leading}
          <div className="min-w-0">
            <h1 className="text-[28px] leading-[1.15] font-bold tracking-[-0.02em] text-ink">
              {title}
            </h1>
            {subtitle ? (
              <p className="mt-1 text-sm text-ink-2">{subtitle}</p>
            ) : null}
          </div>
        </div>
        {children}
      </div>
      {actions ? (
        <div className="ml-auto flex flex-wrap items-center gap-2.5">
          {actions}
        </div>
      ) : null}
    </header>
  )
}
