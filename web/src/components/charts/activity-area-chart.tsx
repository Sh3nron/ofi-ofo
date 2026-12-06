import * as React from "react"
import { cn } from "@/lib/utils"
import { countLabel, formatDate, formatDateTime, formatNumber, formatTime } from "@/lib/format"
import AreaChart, { Area } from "@/components/charts/area-chart"
import { Grid } from "@/components/charts/grid"
import { XAxis } from "@/components/charts/x-axis"
import { ChartTooltip } from "@/components/charts/tooltip/chart-tooltip"
import { useChartStable } from "@/components/charts/chart-context"

export interface ActivityPoint {
  date: Date
  calls: number
  errors: number
}

export interface ActivityAreaChartProps {
  data: ActivityPoint[]
  /** Visible summary above the plot (also the accessible name). */
  summary?: React.ReactNode
  /** Label for the value badge unit, e.g. "calls/h". */
  valueSuffix?: string
  /** Aspect ratio; the default is roughly 250px tall at content width. */
  aspectRatio?: string
  showErrors?: boolean
  showTooltip?: boolean
  loading?: boolean
  className?: string
  ariaLabel?: string
}

function TerminalValueBadge({
  dataKey,
  suffix,
}: {
  dataKey: string
  suffix: string
}) {
  const { data, xAccessor, xScale, yScale, width, margin } = useChartStable()
  const last = data[data.length - 1]
  if (!last) return null
  const value = Number(last[dataKey])
  if (!Number.isFinite(value)) return null

  const pointX = xScale(xAccessor(last))
  const pointY = yScale(value)
  const text = `${formatNumber(Math.round(value))}${suffix}`
  const boxWidth = Math.max(52, text.length * 7.2 + 18)
  const boxHeight = 26
  const maxX = width - margin.right - boxWidth
  const minX = margin.left
  const x = Math.min(Math.max(pointX - boxWidth - 10, minX), Math.max(minX, maxX))
  const y = Math.max(margin.top + boxHeight / 2, pointY - boxHeight / 2)

  return (
    <g pointerEvents="none" aria-hidden>
      <rect
        x={x}
        y={y}
        width={boxWidth}
        height={boxHeight}
        rx={boxHeight / 2}
        fill="var(--ink)"
      />
      <text
        x={x + boxWidth / 2}
        y={y + boxHeight / 2 + 4}
        textAnchor="middle"
        fill="var(--bg)"
        fontSize={12}
        fontWeight={700}
        fontFamily="var(--font-sans)"
      >
        {text}
      </text>
    </g>
  )
}

/**
 * Calls and errors over time. Bklit AreaChart underneath; the summary is text
 * (not just a visual plot) and a screen-reader table repeats the series.
 */
function ActivityAreaChartImpl({
  data,
  summary,
  valueSuffix = "/h",
  aspectRatio = "1000 / 250",
  showErrors = true,
  showTooltip = true,
  loading = false,
  className,
  ariaLabel,
}: ActivityAreaChartProps) {
  const points = React.useMemo(
    () =>
      data.map((point) => ({
        date: point.date instanceof Date ? point.date : new Date(point.date),
        calls: point.calls,
        errors: point.errors,
      })),
    [data]
  )

  // Label by time of day for short ranges, by date once the data spans days.
  const spanMs =
    points.length > 1
      ? points[points.length - 1]!.date.getTime() - points[0]!.date.getTime()
      : 0
  const tickLabel = spanMs > 36 * 3600_000 ? formatDate : formatTime
  const rowLabel = spanMs > 36 * 3600_000 ? formatDateTime : formatTime

  const totalCalls = points.reduce((sum, point) => sum + point.calls, 0)
  const totalErrors = points.reduce((sum, point) => sum + point.errors, 0)
  const generatedSummary = `${countLabel(totalCalls, "call")} in this period · ${countLabel(totalErrors, "error")}${showErrors ? " (dashed)" : ""}`
  const label =
    ariaLabel ??
    `Agent activity chart. ${typeof summary === "string" ? summary : generatedSummary}`

  return (
    <figure className={cn("min-w-0", className)}>
      <figcaption className="text-[13px] text-ink-2">
        {summary ?? generatedSummary}
      </figcaption>
      <div role="img" aria-label={label} className="mt-3">
        <AreaChart
          data={points}
          xDataKey="date"
          aspectRatio={aspectRatio}
          className="min-h-44"
          margin={{ top: 28, right: 16, bottom: 46, left: 8 }}
          status={loading ? "loading" : "ready"}
          loadingLabel={loading ? "Loading activity…" : undefined}
        >
          <Grid horizontal numTicksRows={4} stroke="var(--chart-grid)" />
          <Area
            dataKey="calls"
            fill="var(--ink)"
            fillOpacity={0.12}
            stroke="var(--ink)"
            strokeWidth={2}
            fadeBottom={100}
          />
          {showErrors ? (
            <Area
              dataKey="errors"
              fillOpacity={0}
              fill="var(--danger)"
              stroke="var(--danger)"
              strokeWidth={1.6}
              dashFromIndex={0}
              dashArray="4 4"
              showHighlight={false}
            />
          ) : null}
          <TerminalValueBadge dataKey="calls" suffix={valueSuffix} />
          <XAxis
            numTicks={{ base: 3, sm: 4, md: 5, lg: 6 }}
            labels={points.map((point) => tickLabel(point.date))}
          />
          {showTooltip ? <ChartTooltip /> : null}
        </AreaChart>
      </div>
      <table className="sr-only">
        <caption>{label}</caption>
        <thead>
          <tr>
            <th scope="col">Time</th>
            <th scope="col">Calls</th>
            {showErrors ? <th scope="col">Errors</th> : null}
          </tr>
        </thead>
        <tbody>
          {points.map((point) => (
            <tr key={point.date.toISOString()}>
              <th scope="row">{rowLabel(point.date)}</th>
              <td>{point.calls}</td>
              {showErrors ? <td>{point.errors}</td> : null}
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  )
}

/**
 * The chart owns a one-time enter animation. Memoising the wrapper means a
 * parent re-render (palette switch, filter chrome outside the data) does not
 * restart that animation and blank the series while it replays.
 */
export const ActivityAreaChart = React.memo(ActivityAreaChartImpl)
