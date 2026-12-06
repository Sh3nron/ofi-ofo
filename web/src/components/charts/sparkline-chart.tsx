import * as React from "react"
import { cn } from "@/lib/utils"
import {
  AreaSparkline,
  BarSparkline,
  LineSparkline,
} from "@/components/charts/sparkline"

export interface SparklineProps {
  data: readonly number[]
  /** Height in px. Device cards use 64. */
  height?: number
  /** Width in px; omit to fill the parent. */
  width?: number
  variant?: "area" | "line" | "bar"
  /** Defaults to the first chart colour; pass `var(--ok)` for status series. */
  color?: string
  /** Accessible summary, e.g. "Calls over the last 24 hours". */
  label: string
  className?: string
}

/**
 * Tiny trend line for device and agent cards. One Bklit sparkline path, no
 * axes; the accessible name carries the meaning.
 */
export function Sparkline({
  data,
  height = 64,
  width,
  variant = "area",
  color = "var(--chart-1)",
  label,
  className,
}: SparklineProps) {
  const points = React.useMemo(() => data.map((value) => ({ value })), [data])

  const common = {
    data: points,
    dataKey: "value" as const,
    height,
    width,
    color,
    padding: 4,
    "aria-label": label,
  }

  return (
    <div className={cn("min-w-0", className)}>
      {variant === "bar" ? (
        <BarSparkline {...common} barRadius={2} />
      ) : variant === "line" ? (
        <LineSparkline {...common} strokeWidth={2} endDot />
      ) : (
        <AreaSparkline
          {...common}
          strokeWidth={2}
          endDot
          fill="gradient"
          fillOpacity={0.28}
        />
      )}
    </div>
  )
}
