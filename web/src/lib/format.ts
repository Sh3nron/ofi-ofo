const RELATIVE = new Intl.RelativeTimeFormat("en", { numeric: "auto" })

const numberFormat = new Intl.NumberFormat("en")
const compactFormat = new Intl.NumberFormat("en", {
  notation: "compact",
  maximumFractionDigits: 1,
})

const dateFormat = new Intl.DateTimeFormat("en", {
  month: "short",
  day: "numeric",
  year: "numeric",
})

const dateTimeFormat = new Intl.DateTimeFormat("en", {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
})

const timeFormat = new Intl.DateTimeFormat("en", {
  hour: "numeric",
  minute: "2-digit",
})

/** "just now", "2 min ago", "Yesterday", "Dec 3, 2026". */
export function relativeTime(value: Date | number | string | null | undefined): string {
  if (value === null || value === undefined || value === "") return "Never"
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return "Never"
  const seconds = Math.round((date.getTime() - Date.now()) / 1000)
  const abs = Math.abs(seconds)

  if (abs < 45) return "just now"
  if (abs < 90) return "1 min ago"
  const future = seconds > 0
  const short = (n: number, unit: string) => (future ? `in ${n} ${unit}` : `${n} ${unit} ago`)
  if (abs < 60 * 60) return short(Math.round(abs / 60), "min")
  if (abs < 60 * 60 * 24) return short(Math.round(abs / 3600), "h")
  if (abs < 60 * 60 * 48) return "yesterday"
  if (abs < 60 * 60 * 24 * 7) {
    return RELATIVE.format(Math.round(seconds / 86_400), "day")
  }
  return dateFormat.format(date)
}

export function formatDate(value: Date | number | string): string {
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? "—" : dateFormat.format(date)
}

export function formatDateTime(value: Date | number | string): string {
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? "—" : dateTimeFormat.format(date)
}

export function formatTime(value: Date | number | string): string {
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? "—" : timeFormat.format(date)
}

export function formatNumber(value: number, compact = false): string {
  if (!Number.isFinite(value)) return "—"
  return (compact ? compactFormat : numberFormat).format(value)
}

export function formatPercent(value: number, digits = 0): string {
  if (!Number.isFinite(value)) return "—"
  return `${value.toFixed(digits)}%`
}

/** "+12%", "−3%", "No change". */
export function percentChange(current: number, previous: number): string {
  if (previous === 0) {
    return current === 0 ? "No change" : "New"
  }
  const change = ((current - previous) / previous) * 100
  if (Math.abs(change) < 0.5) return "No change"
  const sign = change > 0 ? "+" : "−"
  return `${sign}${Math.abs(change).toFixed(0)}%`
}

export function changeDirection(current: number, previous: number): "up" | "down" | "flat" {
  if (previous === 0 && current === 0) return "flat"
  if (current === previous) return "flat"
  return current > previous ? "up" : "down"
}

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"]

export function formatBytes(bytes: number, digits = 1): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—"
  if (bytes === 0) return "0 B"
  const exponent = Math.min(
    BYTE_UNITS.length - 1,
    Math.floor(Math.log(bytes) / Math.log(1024))
  )
  const value = bytes / 1024 ** exponent
  const unit = BYTE_UNITS[exponent] ?? "B"
  return `${value.toFixed(exponent === 0 ? 0 : digits)} ${unit}`
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—"
  if (ms < 1000) return `${Math.round(ms)} ms`
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds} s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} min`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} h`
  return `${Math.round(hours / 24)} d`
}

export function pluralize(count: number, singular: string, plural?: string): string {
  return count === 1 ? singular : (plural ?? `${singular}s`)
}

/** "1,284 calls" / "1 call". */
export function countLabel(count: number, singular: string, plural?: string): string {
  return `${formatNumber(count)} ${pluralize(count, singular, plural)}`
}

export function initials(name: string): string {
  const trimmed = name.trim()
  return trimmed ? trimmed.slice(0, 1).toUpperCase() : "O"
}

/** Clamp a bucket count into a friendly 24H label. */
export function bucketLabel(count: number): string {
  if (count <= 24) return "24H"
  if (count <= 48) return "48H"
  if (count <= 24 * 7) return "7D"
  if (count <= 24 * 30) return "30D"
  return "All"
}
