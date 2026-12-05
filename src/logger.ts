import type { Logger } from "./types.ts"

const ORDER = { debug: 10, info: 20, warn: 30, error: 40 } as const

export function createLogger(
  level: "debug" | "info" | "warn" | "error" = "info"
): Logger {
  const minimum = ORDER[level]
  const write = (
    kind: "debug" | "info" | "warn" | "error",
    message: string,
    data?: Record<string, unknown>
  ) => {
    if (ORDER[kind] < minimum) return
    const time = new Date().toISOString().slice(11, 19)
    const extra =
      data && Object.keys(data).length > 0
        ? ` ${JSON.stringify(data, (_key, value) =>
            typeof value === "string" && value.length > 400
              ? `${value.slice(0, 400)}…`
              : value
          )}`
        : ""
    const line = `${time} ${kind.padEnd(5)} ${message}${extra}\n`
    if (kind === "error" || kind === "warn") process.stderr.write(line)
    else process.stdout.write(line)
  }
  return {
    debug: (message, data) => write("debug", message, data),
    info: (message, data) => write("info", message, data),
    warn: (message, data) => write("warn", message, data),
    error: (message, data) => write("error", message, data),
  }
}
