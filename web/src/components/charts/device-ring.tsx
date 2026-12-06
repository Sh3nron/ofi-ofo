import * as React from "react"
import { ArrowDownRight, ArrowUpRight, Minus } from "lucide-react"
import { cn } from "@/lib/utils"
import { formatNumber } from "@/lib/format"
import { PieChart } from "@/components/charts/pie-chart"
import { PieCenter } from "@/components/charts/pie-center"
import { PieSlice } from "@/components/charts/pie-slice"
import { Chip } from "@/components/chip"

export interface RingSegment {
  label: string
  value: number
  /** Defaults to the multi-hue chart palette. */
  color?: string
}

export interface DeviceRingProps {
  segments: RingSegment[]
  /** Defaults to the sum of segment values. */
  total?: number
  centerLabel?: string
  /** Optional "12% vs yesterday" line under the total. */
  trendLabel?: string
  trendDirection?: "up" | "down" | "flat"
  /** Diameter in px; omit to fill the parent width. */
  /** Outer diameter in px. Defaults to the mockup's 250. */
  size?: number
  showLegend?: boolean
  className?: string
  ariaLabel?: string
}

const PALETTE = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
  "var(--chart-6)",
]

const TREND_ICON = {
  up: ArrowUpRight,
  down: ArrowDownRight,
  flat: Minus,
}

const TREND_COLOR = {
  up: "text-ok-ink",
  down: "text-danger-ink",
  flat: "text-ink-2",
}

/**
 * Segmented ring chart for "activity by device": labeled legend chips and the
 * total in the center. Bklit PieChart in donut mode.
 */
export function DeviceRing({
  segments,
  total,
  centerLabel = "calls today",
  trendLabel,
  trendDirection = "flat",
  size = 250,
  showLegend = true,
  className,
  ariaLabel,
}: DeviceRingProps) {
  const sum = total ?? segments.reduce((acc, segment) => acc + segment.value, 0)
  const data = React.useMemo(
    () =>
      segments.map((segment, index) => ({
        label: segment.label,
        value: Math.max(0, segment.value),
        color: segment.color ?? PALETTE[index % PALETTE.length],
      })),
    [segments]
  )

  // Mockup ring: ~14px stroke at 250px, i.e. inner radius ≈ 88% of outer.
  const ringWidth = 14
  const hoverOffset = 5
  const innerRadius = Math.max(
    0,
    Math.round(size / 2 - hoverOffset - ringWidth)
  )

  const label =
    ariaLabel ??
    `Activity by device: ${segments
      .map((segment) => `${segment.label} ${Math.round((segment.value / (sum || 1)) * 100)}%`)
      .join(", ")}`

  const TrendIcon = TREND_ICON[trendDirection]

  return (
    <figure className={cn("flex min-w-0 flex-col items-center", className)}>
      <div
        className="mx-auto"
        role="img"
        aria-label={label}
        style={{ width: size, height: size }}
      >
        <PieChart
          data={data}
          innerRadius={innerRadius}
          padAngle={0.035}
          cornerRadius={7}
          hoverOffset={hoverOffset}
          size={size}
        >
          {data.map((segment, index) => (
            <PieSlice key={segment.label} index={index} color={segment.color} />
          ))}
          <PieCenter defaultLabel={centerLabel}>
            {({ value, label: hoveredLabel }) => (
              <div className="flex flex-col items-center text-center">
                <span className="num text-3xl leading-none font-bold tracking-title text-ink">
                  {formatNumber(Math.round(value))}
                </span>
                <span className="mt-1.5 max-w-[9rem] text-caption text-ink-2">
                  {hoveredLabel}
                </span>
                {trendLabel ? (
                  <span
                    className={cn(
                      "mt-1.5 inline-flex items-center gap-0.5 text-[11px] font-semibold whitespace-nowrap",
                      TREND_COLOR[trendDirection]
                    )}
                  >
                    <TrendIcon className="size-3.5" aria-hidden />
                    {trendLabel}
                  </span>
                ) : null}
              </div>
            )}
          </PieCenter>
        </PieChart>
      </div>

      {showLegend ? (
        <ul className="mt-2 grid w-full grid-cols-2 gap-x-4 gap-y-2">
          {data.map((segment) => {
            const percent = sum > 0 ? Math.round((segment.value / sum) * 100) : 0
            return (
              <li key={segment.label} className="flex min-w-0 items-center gap-2">
                <Chip size="sm" className="w-full justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span
                      aria-hidden
                      className="size-2 flex-none rounded-full"
                      style={{ backgroundColor: segment.color }}
                    />
                    <span className="truncate">{segment.label}</span>
                  </span>
                  <span className="num font-semibold text-ink-2">{percent}%</span>
                </Chip>
              </li>
            )
          })}
        </ul>
      ) : null}

      <table className="sr-only">
        <caption>{label}</caption>
        <thead>
          <tr>
            <th scope="col">Device</th>
            <th scope="col">Calls</th>
            <th scope="col">Share</th>
          </tr>
        </thead>
        <tbody>
          {data.map((segment) => (
            <tr key={segment.label}>
              <th scope="row">{segment.label}</th>
              <td>{segment.value}</td>
              <td>{sum > 0 ? Math.round((segment.value / sum) * 100) : 0}%</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  )
}
