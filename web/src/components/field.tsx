import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { Check, CircleAlert } from "lucide-react"
import { cn } from "@/lib/utils"

const input = cva(
  [
    "w-full rounded-xl border bg-surface-inset text-ink placeholder:text-ink-3",
    "outline-none transition-colors focus-visible:border-brand",
    "focus-visible:ring-2 focus-visible:ring-brand/30 disabled:cursor-not-allowed disabled:opacity-50",
  ],
  {
    variants: {
      size: {
        md: "h-12 px-3.5 text-body",
        sm: "h-10 px-3 text-sm",
      },
      invalid: {
        true: "border-danger/60 focus-visible:border-danger focus-visible:ring-danger/25",
        false: "border-line-2",
      },
    },
    defaultVariants: { size: "md", invalid: false },
  }
)

export interface InputProps
  extends Omit<React.ComponentProps<"input">, "size">,
    VariantProps<typeof input> {}

export const Input = React.forwardRef<HTMLInputElement, InputProps>(
  function Input({ className, size, invalid, ...props }, ref) {
    return (
      <input
        ref={ref}
        aria-invalid={invalid || undefined}
        className={cn(input({ size, invalid }), className)}
        {...props}
      />
    )
  }
)

const textarea = cva(
  [
    "w-full rounded-xl border border-line-2 bg-surface-inset px-3.5 py-3 text-body text-ink",
    "placeholder:text-ink-3 outline-none transition-colors focus-visible:border-brand",
    "focus-visible:ring-2 focus-visible:ring-brand/30 disabled:cursor-not-allowed disabled:opacity-50",
  ],
  {
    variants: {
      invalid: {
        true: "border-danger/60 focus-visible:border-danger focus-visible:ring-danger/25",
        false: "",
      },
    },
    defaultVariants: { invalid: false },
  }
)

export interface TextareaProps
  extends React.ComponentProps<"textarea">,
    VariantProps<typeof textarea> {}

export const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(
  function Textarea({ className, invalid, ...props }, ref) {
    return (
      <textarea
        ref={ref}
        aria-invalid={invalid || undefined}
        className={cn(textarea({ invalid }), className)}
        {...props}
      />
    )
  }
)

const label = cva("mb-1.5 block text-small font-semibold text-ink-2")

export interface FieldProps
  extends Omit<InputProps, "id" | "invalid"> {
  label: React.ReactNode
  id?: string
  hint?: React.ReactNode
  /** Error beside the field, written as a fix. */
  error?: React.ReactNode
  /** Positive validation message, e.g. "10 or more characters". */
  success?: React.ReactNode
  optional?: boolean
  /** A control rendered inside the input on the trailing edge (e.g. Show). */
  trailing?: React.ReactNode
  containerClassName?: string
  labelClassName?: string
}

/**
 * Label + input + hint or inline error. Errors appear next to the field and
 * say how to fix the problem; success messages confirm live validation.
 */
export function Field({
  label: labelText,
  id,
  hint,
  error,
  success,
  optional,
  trailing,
  className,
  containerClassName,
  labelClassName,
  required,
  ...props
}: FieldProps) {
  const generatedId = React.useId()
  const fieldId = id ?? generatedId
  const messageId = `${fieldId}-message`
  const message = error ?? success ?? hint
  const hasError = Boolean(error)

  return (
    <div className={cn("w-full", containerClassName)}>
      <label htmlFor={fieldId} className={cn(label(), labelClassName)}>
        {labelText}
        {optional ? (
          <span className="ml-1 font-normal text-ink-3">(optional)</span>
        ) : null}
      </label>
      <div className="relative">
        <Input
          id={fieldId}
          required={required}
          invalid={hasError}
          aria-describedby={message ? messageId : undefined}
          className={cn(trailing && "pr-16", className)}
          {...props}
        />
        {trailing ? (
          <div className="absolute inset-y-0 right-2 flex items-center">{trailing}</div>
        ) : null}
      </div>
      {message ? (
        <p
          id={messageId}
          role={hasError ? "alert" : undefined}
          className={cn(
            "mt-1.5 flex items-center gap-1.5 text-caption",
            hasError ? "text-danger-ink" : success ? "text-ok-ink" : "text-ink-2"
          )}
        >
          {hasError ? (
            <CircleAlert className="size-3.5 flex-none" aria-hidden />
          ) : success ? (
            <Check className="size-3.5 flex-none" aria-hidden />
          ) : null}
          {message}
        </p>
      ) : null}
    </div>
  )
}

export interface FieldGroupProps {
  label: React.ReactNode
  htmlFor?: string
  hint?: React.ReactNode
  error?: React.ReactNode
  optional?: boolean
  className?: string
  children: React.ReactNode
}

/** Label + hint/error wrapper for non-input controls (segmented, lists). */
export function FieldGroup({
  label: labelText,
  htmlFor,
  hint,
  error,
  optional,
  className,
  children,
}: FieldGroupProps) {
  return (
    <div className={cn("w-full", className)}>
      <div className={label()}>
        <span id={htmlFor ? `${htmlFor}-label` : undefined}>{labelText}</span>
        {optional ? (
          <span className="ml-1 font-normal text-ink-3">(optional)</span>
        ) : null}
      </div>
      {children}
      {error ? (
        <p role="alert" className="mt-1.5 flex items-center gap-1.5 text-caption text-danger-ink">
          <CircleAlert className="size-3.5 flex-none" aria-hidden />
          {error}
        </p>
      ) : hint ? (
        <p className="mt-1.5 text-caption text-ink-2">{hint}</p>
      ) : null}
    </div>
  )
}
