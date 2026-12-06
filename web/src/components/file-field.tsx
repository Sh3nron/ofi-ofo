import * as React from "react"
import { Paperclip } from "lucide-react"
import { cn } from "@/lib/utils"
import { Button } from "@/components/button"

export interface FileFieldProps {
  label: React.ReactNode
  id?: string
  /** Input `accept` attribute, e.g. ".pem,.key,text/plain". */
  accept?: string
  /** The chosen file, owned by the caller. */
  file?: File | null
  onFileChange: (file: File | null) => void
  /** Shown when no file is chosen yet. */
  emptyLabel?: string
  /** Button label when nothing is chosen yet. */
  chooseLabel?: string
  /** Button label after a file is chosen. */
  replaceLabel?: string
  hint?: React.ReactNode
  error?: React.ReactNode
  disabled?: boolean
  className?: string
}

/**
 * Label + choose button + selected file name, the same file-picking shape in
 * every form. The native input stays visually hidden; the button is real and
 * keyboard reachable, and hint/error text sits under it like a Field.
 */
export const FileField = React.forwardRef<HTMLInputElement, FileFieldProps>(
  function FileField(
    {
      label,
      id,
      accept,
      file,
      onFileChange,
      emptyLabel = "No file chosen",
      chooseLabel = "Choose File…",
      replaceLabel = "Choose Another File…",
      hint,
      error,
      disabled = false,
      className,
    },
    ref
  ) {
    const generatedId = React.useId()
    const fieldId = id ?? generatedId
    const messageId = `${fieldId}-message`
    const message = error ?? hint
    const inputRef = React.useRef<HTMLInputElement | null>(null)

    function setRef(node: HTMLInputElement | null) {
      inputRef.current = node
      if (typeof ref === "function") ref(node)
      else if (ref) ref.current = node
    }

    return (
      <div className={cn("w-full", className)}>
        <label
          htmlFor={fieldId}
          className="mb-1.5 block text-small font-semibold text-ink-2"
        >
          {label}
        </label>
        <input
          ref={setRef}
          id={fieldId}
          type="file"
          accept={accept}
          disabled={disabled}
          aria-describedby={message ? messageId : undefined}
          aria-invalid={error ? true : undefined}
          className="sr-only"
          onChange={(event) => {
            const next = event.target.files?.[0] ?? null
            // Allow choosing the same file again after a failed import.
            event.target.value = ""
            onFileChange(next)
          }}
        />
        <div className="flex flex-wrap items-center gap-2.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled}
            onClick={() => inputRef.current?.click()}
          >
            <Paperclip className="size-3.5" aria-hidden />
            {file ? replaceLabel : chooseLabel}
          </Button>
          <span className="min-w-0 truncate text-caption text-ink-2">
            {file?.name ?? emptyLabel}
          </span>
        </div>
        {message ? (
          <p
            id={messageId}
            role={error ? "alert" : undefined}
            className={cn(
              "mt-1.5 text-caption",
              error ? "text-danger-ink" : "text-ink-2"
            )}
          >
            {message}
          </p>
        ) : null}
      </div>
    )
  }
)
