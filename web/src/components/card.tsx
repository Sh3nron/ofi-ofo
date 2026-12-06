import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"

const card = cva(
  "relative min-w-0 rounded-2xl border border-line bg-card text-card-foreground",
  {
    variants: {
      padding: {
        default: "p-5 sm:p-6",
        compact: "p-4",
        none: "",
      },
      tone: {
        default: "",
        promo: "overflow-hidden promo-glow",
      },
    },
    defaultVariants: {
      padding: "default",
      tone: "default",
    },
  }
)

export interface CardProps
  extends React.ComponentProps<"div">,
    VariantProps<typeof card> {}

/**
 * Content surface. Near-opaque by design (HIG: no Liquid Glass in the content
 * layer); only navigation, popovers, sheets and toasts use blur.
 */
export function Card({ className, padding, tone, children, ...props }: CardProps) {
  return (
    <div className={cn(card({ padding, tone }), className)} {...props}>
      {children}
    </div>
  )
}

const header = cva("flex flex-wrap items-start gap-3")

export interface CardHeaderProps
  extends Omit<React.ComponentProps<"div">, "title">,
    VariantProps<typeof header> {
  title: React.ReactNode
  subtitle?: React.ReactNode
  actions?: React.ReactNode
}

/** Card title row: title + optional subtitle, trailing actions on the right. */
export function CardHeader({
  title,
  subtitle,
  actions,
  className,
  ...props
}: CardHeaderProps) {
  return (
    <div className={cn(header(), className)} {...props}>
      <div className="min-w-0">
        <h2 className="text-title leading-tight font-[650] tracking-tight">
          {title}
        </h2>
        {subtitle ? (
          <p className="mt-0.5 text-small text-ink-2">{subtitle}</p>
        ) : null}
      </div>
      {actions ? (
        <div className="ml-auto flex flex-wrap items-center gap-2">{actions}</div>
      ) : null}
    </div>
  )
}
