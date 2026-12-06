import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { Loader2 } from "lucide-react"
import { Slot } from "radix-ui"
import { cn } from "@/lib/utils"

const button = cva(
  [
    "inline-flex items-center justify-center gap-2 rounded-full font-semibold whitespace-nowrap",
    "shadow-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/60",
    "focus-visible:ring-offset-0 focus-visible:outline-none active:translate-y-0",
    "disabled:pointer-events-none disabled:opacity-40 select-none",
    "[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  ],
  {
    variants: {
      variant: {
        primary:
          "border border-transparent bg-brand text-on-accent hover:bg-brand-2 active:bg-brand-2",
        white:
          "border border-transparent bg-ink text-background hover:bg-ink/90 active:bg-ink/85",
        outline:
          "border border-line-2 bg-transparent text-ink hover:bg-ink/6 active:bg-ink/10",
        ghost:
          "border border-transparent bg-transparent text-ink-2 hover:bg-ink/6 hover:text-ink active:bg-ink/10",
        danger:
          "border border-danger/35 bg-transparent text-danger-ink hover:bg-danger/10 active:bg-danger/15",
        "danger-fill":
          "border border-transparent bg-danger text-destructive-foreground hover:bg-danger/90 active:bg-danger/85",
      },
      size: {
        sm: "h-9 gap-1.5 px-3.5 text-small",
        md: "h-11 px-5 text-sm",
        lg: "h-12 px-6 text-body",
        icon: "size-10 rounded-full p-0",
      },
    },
    defaultVariants: {
      variant: "outline",
      size: "md",
    },
  }
)

export type ButtonVariant = NonNullable<
  VariantProps<typeof button>["variant"]
>
export type ButtonSize = NonNullable<VariantProps<typeof button>["size"]>

export interface ButtonProps
  extends React.ComponentProps<"button">,
    VariantProps<typeof button> {
  asChild?: boolean
  loading?: boolean
}

/**
 * The dashboard's pill button. One prominent (`primary`) button per view on
 * the trailing side. Destructive verbs use `danger-fill` inside ConfirmDialog.
 */
export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  function Button(
    {
      className,
      variant,
      size,
      loading = false,
      disabled,
      children,
      type,
      asChild = false,
      ...props
    },
    ref
  ) {
    if (asChild) {
      // Slot needs exactly one child element; the loading spinner is skipped.
      return (
        <Slot.Root
          className={cn(button({ variant, size }), className)}
          aria-disabled={disabled || undefined}
          {...props}
        >
          {children}
        </Slot.Root>
      )
    }
    return (
      // A plain <button>: the shadcn base button carries its own hover and
      // dark-mode classes, which would override these variants.
      <button
        ref={ref}
        type={type ?? "button"}
        disabled={disabled || loading}
        aria-busy={loading || undefined}
        className={cn(button({ variant, size }), className)}
        {...props}
      >
        {loading ? <Loader2 className="size-4 animate-spin" aria-hidden /> : null}
        {children}
      </button>
    )
  }
)
