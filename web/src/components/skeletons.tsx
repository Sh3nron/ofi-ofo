import { cn } from "@/lib/utils"
import { Skeleton as UiSkeleton } from "@/components/ui/skeleton"

/** Base shimmer block. Compose these; do not hand-build loading layouts. */
export function Skeleton({ className }: { className?: string }) {
  return <UiSkeleton className={cn("bg-ink/8", className)} />
}

export function SkeletonText({
  lines = 3,
  className,
}: {
  lines?: number
  className?: string
}) {
  return (
    <div className={cn("space-y-2", className)} aria-hidden>
      {Array.from({ length: lines }, (_, index) => (
        <Skeleton
          key={index}
          className={cn("h-3.5 rounded-full", index === lines - 1 ? "w-2/3" : "w-full")}
        />
      ))}
    </div>
  )
}

export function SkeletonCard({
  lines = 3,
  className,
  chart = false,
}: {
  lines?: number
  className?: string
  chart?: boolean
}) {
  return (
    <div
      className={cn(
        "rounded-2xl border border-line bg-card p-5 sm:p-6",
        className
      )}
      aria-busy
      aria-label="Loading"
    >
      <Skeleton className="h-5 w-32 rounded-full" />
      <Skeleton className="mt-2 h-3 w-48 rounded-full" />
      <div className="mt-5">
        <SkeletonText lines={lines} />
      </div>
      {chart ? <Skeleton className="mt-5 h-40 w-full rounded-xl" /> : null}
    </div>
  )
}

export function SkeletonList({
  rows = 4,
  className,
}: {
  rows?: number
  className?: string
}) {
  return (
    <div
      className={cn(
        "overflow-hidden rounded-3xl border border-line bg-card",
        className
      )}
      aria-busy
      aria-label="Loading list"
    >
      {Array.from({ length: rows }, (_, index) => (
        <div
          key={index}
          className="flex items-center gap-3.5 border-t border-line px-5 py-4 first:border-t-0"
        >
          <Skeleton className="size-11 flex-none rounded-xl" />
          <div className="flex-1">
            <Skeleton className="h-4 w-40 rounded-full" />
            <Skeleton className="mt-2 h-3 w-56 rounded-full" />
          </div>
          <Skeleton className="h-5 w-16 flex-none rounded-full" />
        </div>
      ))}
    </div>
  )
}

export function SkeletonChart({ className }: { className?: string }) {
  return (
    <div className={cn("rounded-2xl border border-line bg-card p-5 sm:p-6", className)} aria-busy aria-label="Loading chart">
      <Skeleton className="h-5 w-36 rounded-full" />
      <Skeleton className="mt-2 h-3 w-64 rounded-full" />
      <Skeleton className="mt-5 h-52 w-full rounded-xl" />
    </div>
  )
}

export function SkeletonPage({ title = true }: { title?: boolean }) {
  return (
    <div aria-busy aria-label="Loading page">
      {title ? (
        <div className="mb-6">
          <Skeleton className="h-8 w-48 rounded-full" />
          <Skeleton className="mt-2 h-4 w-80 rounded-full" />
        </div>
      ) : null}
      <div className="grid gap-5 lg:grid-cols-12">
        <SkeletonCard className="lg:col-span-8" chart />
        <SkeletonCard className="lg:col-span-4" lines={5} />
      </div>
      <SkeletonList className="mt-5" />
    </div>
  )
}

export function SkeletonStats({
  count = 3,
  className,
}: {
  count?: number
  className?: string
}) {
  return (
    <div className={cn("grid gap-4 sm:grid-cols-3", className)} aria-busy aria-label="Loading totals">
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className="rounded-2xl border border-line bg-card p-5">
          <Skeleton className="h-3 w-20 rounded-full" />
          <Skeleton className="mt-3 h-8 w-24 rounded-full" />
        </div>
      ))}
    </div>
  )
}
