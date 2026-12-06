/** Small helpers shared by the Add Device forms. No visual styling here. */

export function slugify(
  value: string,
  fallback: string,
  maxLength = 60
): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, maxLength)
  const candidate = slug || fallback
  return /^[a-z]/.test(candidate) ? candidate : `${fallback}-${candidate}`.slice(0, maxLength)
}

/** First free id: `base`, `base-2`, `base-3`… */
export function uniqueId(
  base: string,
  taken: Iterable<string>,
  maxLength = 60
): string {
  const used = new Set(taken)
  if (!used.has(base)) return base
  for (let index = 2; index < 1000; index += 1) {
    const suffix = `-${index}`
    const candidate = `${base.slice(0, maxLength - suffix.length)}${suffix}`
    if (!used.has(candidate)) return candidate
  }
  return base
}

export function parseHostPort(serial: string): { host: string; port: number } | null {
  const index = serial.lastIndexOf(":")
  if (index <= 0) return null
  const host = serial.slice(0, index).trim()
  const portText = serial.slice(index + 1).trim()
  if (!/^[a-zA-Z0-9.-]+$/.test(host) || !/^\d+$/.test(portText)) return null
  const port = Number(portText)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return { host, port }
}

export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username &&
      !url.password
    )
  } catch {
    return false
  }
}

export function isAbsolutePath(value: string): boolean {
  return (
    value.startsWith("/") &&
    value !== "/" &&
    !value.split("/").includes("..")
  )
}

/** Split comma, semicolon or newline separated values, keeping order. */
export function parseList(value: string): string[] {
  return [
    ...new Set(
      value
        .split(/[\n,;]+/)
        .map((entry) => entry.trim())
        .filter(Boolean)
    ),
  ]
}

/** Pull the bare `ssh-ed25519 …` key out of a ssh-keyscan line. */
export function extractEd25519HostKey(value: string): string | null {
  const match = value.match(/ssh-ed25519\s+[A-Za-z0-9+/]{68}/)
  return match ? match[0] : null
}

export function friendlyScanError(message: string): string {
  if (/adb|platform-tools|ENOENT|not found|command not found/i.test(message)) {
    return "Android tools (adb) are not available on this gateway. Install Android platform tools, then scan again."
  }
  return message
}

/** Server messages are already written as fixes; this only softens unknowns. */
export function messageOf(error: unknown): string {
  return error instanceof Error && error.message
    ? error.message
    : "Something went wrong. Try again."
}
