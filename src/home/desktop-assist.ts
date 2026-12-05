import { readFile } from "node:fs/promises"
import type { ExecResult, ToolDefinition } from "../types.ts"
import {
  HOME_IMAGE_MAX_BYTES,
  HomeToolError,
  homeImage,
  requireHome,
  requireTarget,
} from "./contract.ts"
import type { HomeImage } from "./contract.ts"
import { execFileBytes } from "../exec.ts"
import {
  ToolInputError,
  schema,
  str,
  stringProperty,
} from "../tools/validate.ts"

/**
 * Linux X11 desktop assistance for one owner-configured window.
 *
 * This module deliberately speaks only to the `xdotool` binary found on the
 * gateway host, and only in the gateway's own local X11 desktop session. It
 * never focuses a window, never falls back to the currently focused window,
 * never uses screen coordinates or the mouse, and never runs an arbitrary
 * command: every subprocess invocation is a fixed `xdotool` subcommand built
 * here, with the configured window id passed explicitly via `--window` (or as
 * the explicit window argument for the read-only inspect commands). The one
 * exception is the optional screenshot, which runs the fixed ImageMagick
 * `import -window <configured id> png:-` through the bounded binary exec
 * helper — never `-window root`, never an interactive region/click capture.
 *
 * Native Wayland windows cannot be controlled this way (and current xdotool
 * releases refuse Wayland/XWayland themselves), and there is no native
 * macOS/Windows path at all, so non-Linux hosts and Wayland sessions are
 * refused before anything is executed.
 */

export const DESKTOP_ACTIONS = ["inspect", "press_key", "type_text", "screenshot"] as const
export type DesktopAction = (typeof DESKTOP_ACTIONS)[number]

/**
 * The complete keyboard allowlist. These are navigation keys only: no
 * Return/Enter (which could submit a form or run a terminal command), no
 * BackSpace/Delete (which could delete text), no function keys, no modifier
 * combinations and no printable shortcut keys.
 */
export const DESKTOP_KEYS = [
  "tab",
  "shift_tab",
  "escape",
  "up",
  "down",
  "left",
  "right",
  "page_up",
  "page_down",
  "home",
  "end",
  "space",
] as const
export type DesktopKey = (typeof DESKTOP_KEYS)[number]

/** Exact xdotool keysym for each allowlisted key. The caller never supplies one. */
const KEYSYM_BY_KEY: Record<DesktopKey, string> = {
  tab: "Tab",
  shift_tab: "ISO_Left_Tab",
  escape: "Escape",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  page_up: "Page_Up",
  page_down: "Page_Down",
  home: "Home",
  end: "End",
  space: "space",
}

export const DESKTOP_TEXT_MAX_LENGTH = 200
const MAX_TARGET_ID_LENGTH = 200
const MAX_TITLE_LENGTH = 200
const INSPECT_TIMEOUT_MS = 5_000
const DISPATCH_TIMEOUT_MS = 10_000
const SCREENSHOT_TIMEOUT_MS = 10_000

const ALLOWED_INPUT_KEYS = new Set(["targetId", "action", "key", "text"])

/** Mirrors the owner-config validation for a desktop target's window id. */
const WINDOW_ID_PATTERN = /^0x[0-9a-f]{1,8}$/i
/** `DISPLAY` values such as `:0`, `:0.0` or `localhost:10.0`. */
const DISPLAY_PATTERN = /^[^\s:]*:\d+(?:\.\d+)?$/

interface WindowGeometry {
  x: number
  y: number
  width: number
  height: number
  screen: number
}

interface WindowSnapshot {
  title: string | null
  geometry: WindowGeometry
  /** True/false when xdotool could confirm viewability; null when it could not. */
  mapped: boolean | null
  /** Owning pid from `_NET_WM_PID`, when the application provides one. Never returned to callers. */
  pid: number | null
  /** `/proc/<pid>/stat` start time, when readable. Internal identity check only. */
  processStartTime: string | null
}

function present(input: Record<string, unknown>, key: string): boolean {
  const value = input[key]
  if (value === undefined || value === null) return false
  if (typeof value === "string" && value.trim() === "") return false
  return true
}

function unavailable(message: string): HomeToolError {
  return new HomeToolError("unavailable", message)
}

/**
 * Refuse anything that is not a local Linux X11 desktop session before any
 * subprocess runs. `DISPLAY` alone is not enough: a Wayland session may also
 * carry an XWayland display, whose windows are not the native windows an
 * owner configured, so Wayland sessions are refused outright.
 */
function assertDesktopSession(): void {
  if (process.platform !== "linux") {
    throw new HomeToolError(
      "unsupported",
      "desktop_assist is only supported on a Linux X11 desktop. " +
        "It does not support native macOS or Windows, or Wayland sessions.",
    )
  }
  const sessionType = (process.env.XDG_SESSION_TYPE ?? "").trim().toLowerCase()
  const waylandDisplay = (process.env.WAYLAND_DISPLAY ?? "").trim()
  if (sessionType === "wayland" || waylandDisplay) {
    throw new HomeToolError(
      "unsupported",
      "desktop_assist does not support Wayland sessions: xdotool cannot " +
        "inspect or control native Wayland windows. Run the gateway in a " +
        "local Linux X11 desktop session instead.",
    )
  }
  const display = (process.env.DISPLAY ?? "").trim()
  if (!display) {
    throw unavailable(
      "No X11 display is available to the gateway process. Run the gateway " +
        "in its local Linux X11 desktop session (with DISPLAY set) to use " +
        "desktop_assist; there is no headless or remote fallback.",
    )
  }
  if (!DISPLAY_PATTERN.test(display)) {
    throw unavailable(
      "The gateway's DISPLAY value is not a usable X11 display name, so no " +
        "local desktop window can be confirmed.",
    )
  }
}

/** Run the fixed `xdotool` binary without a shell. Never echoes its stderr. */
async function execXdotool(
  ctx: Parameters<ToolDefinition["run"]>[0],
  args: string[],
  options: { timeoutMs: number; maxBytes: number },
): Promise<ExecResult> {
  if (typeof ctx?.exec !== "function") {
    throw unavailable("No local command transport is available for desktop_assist.")
  }
  let result: ExecResult
  try {
    result = await ctx.exec("xdotool", args, options)
  } catch {
    throw unavailable("The local xdotool binary could not be run.")
  }
  if (!result || typeof result !== "object") {
    throw unavailable("The local xdotool binary returned no result.")
  }
  return result
}

function assertUsableResult(
  result: ExecResult,
  failureMessage: string,
  timeoutMessage: string,
): string {
  if (result.timedOut) throw new HomeToolError("timeout", timeoutMessage)
  if (result.code === 127) {
    throw unavailable(
      "xdotool is not installed on the gateway. Install xdotool locally to " +
        "use desktop_assist on this Linux X11 desktop.",
    )
  }
  if (result.code !== 0) throw unavailable(failureMessage)
  return typeof result.stdout === "string" ? result.stdout : ""
}

/** Reduce a window title to one bounded line; the raw title never carries controls. */
function sanitizeTitle(raw: string): string | null {
  const cleaned = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  if (!cleaned) return null
  return Array.from(cleaned).slice(0, MAX_TITLE_LENGTH).join("")
}

function parseShellInt(value: string | undefined, min: number, max: number): number | null {
  if (value === undefined || !/^-?\d+$/.test(value)) return null
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return null
  return parsed
}

/**
 * Parse `xdotool getwindowgeometry --shell <window>`. The `WINDOW=` value is
 * the confirmation that the id xdotool answered for is the configured id, in
 * decimal; anything else is treated as "could not confirm that window".
 */
function parseGeometry(stdout: string, expectedDecimalId: number): WindowGeometry | null {
  const values = new Map<string, string>()
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^([A-Z]+)=(-?\d+)$/.exec(line.trim())
    if (match) values.set(match[1], match[2])
  }
  const windowId = parseShellInt(values.get("WINDOW"), 0, 0xffffffff)
  const x = parseShellInt(values.get("X"), -1_000_000, 1_000_000)
  const y = parseShellInt(values.get("Y"), -1_000_000, 1_000_000)
  const width = parseShellInt(values.get("WIDTH"), 0, 100_000)
  const height = parseShellInt(values.get("HEIGHT"), 0, 100_000)
  const screen = parseShellInt(values.get("SCREEN"), 0, 1_000)
  if (
    windowId === null ||
    windowId !== expectedDecimalId ||
    x === null ||
    y === null ||
    width === null ||
    height === null ||
    screen === null
  ) {
    return null
  }
  return { x, y, width, height, screen }
}

function parsePid(stdout: string): number | null {
  const trimmed = stdout.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const pid = Number(trimmed)
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 10_000_000) return null
  return pid
}

/**
 * Read field 22 (starttime) of `/proc/<pid>/stat`. The comm field is in
 * parentheses and may contain spaces or parentheses, so parsing resumes
 * after the last `)`; starttime is then token 19 of the remainder. The pid
 * is a validated integer, so this path cannot be steered by caller input.
 * Any failure (process already gone, not our process) yields null.
 */
async function readProcessStartTime(pid: number): Promise<string | null> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8")
    const close = stat.lastIndexOf(")")
    if (close < 0) return null
    const fields = stat.slice(close + 1).trim().split(/\s+/)
    const startTime = fields[19]
    return startTime !== undefined && /^\d+$/.test(startTime) ? startTime : null
  } catch {
    return null
  }
}

/**
 * Best-effort viewability check. `xdotool search` exits non-zero when it
 * finds nothing (grep-like), so an empty answer after the earlier inspect
 * calls already succeeded against the display means "not currently
 * viewable", while a timeout/missing binary means "unknown".
 */
async function probeMapped(
  ctx: Parameters<ToolDefinition["run"]>[0],
  decimalId: number,
  pid: number | null,
): Promise<boolean | null> {
  const args =
    pid !== null
      ? ["search", "--onlyvisible", "--pid", String(pid)]
      : ["search", "--onlyvisible", "."]
  let result: ExecResult
  try {
    result = await execXdotool(ctx, args, { timeoutMs: INSPECT_TIMEOUT_MS, maxBytes: 65_536 })
  } catch {
    return null
  }
  if (result.timedOut || result.code === 127) return null
  const stdout = typeof result.stdout === "string" ? result.stdout : ""
  const listed = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^\d+$/.test(line))
    .map((line) => Number(line))
  if (listed.includes(decimalId)) return true
  // A successful answer that omits the window, and xdotool's grep-like
  // empty failure, both mean the window is not currently viewable.
  if (result.code === 0 || stdout.trim() === "") return false
  return null
}

/**
 * Inspect one configured window: title and geometry via xdotool, owning
 * process via `getwindowpid` when available, and viewability via a
 * `--onlyvisible` search. Throws when the window cannot be confirmed at
 * all; the caller decides whether an unviewable window is merely reported
 * (inspect) or refused (keyboard input).
 */
async function inspectWindow(
  ctx: Parameters<ToolDefinition["run"]>[0],
  windowId: string,
  decimalId: number,
): Promise<WindowSnapshot> {
  const nameResult = await execXdotool(ctx, ["getwindowname", windowId], {
    timeoutMs: INSPECT_TIMEOUT_MS,
    maxBytes: 16_384,
  })
  const nameStdout = assertUsableResult(
    nameResult,
    "That desktop window is not available.",
    "Timed out while confirming that desktop window; nothing was confirmed.",
  )
  const title = sanitizeTitle(nameStdout)

  const geometryResult = await execXdotool(ctx, ["getwindowgeometry", "--shell", windowId], {
    timeoutMs: INSPECT_TIMEOUT_MS,
    maxBytes: 4_096,
  })
  const geometryStdout = assertUsableResult(
    geometryResult,
    "That desktop window could not be confirmed.",
    "Timed out while confirming that desktop window; nothing was confirmed.",
  )
  const geometry = parseGeometry(geometryStdout, decimalId)
  if (!geometry) {
    throw unavailable("That desktop window could not be confirmed.")
  }

  // The owning process is best-effort: not every application publishes
  // `_NET_WM_PID`, and its absence must not fail an otherwise good inspect.
  let pid: number | null = null
  try {
    const pidResult = await execXdotool(ctx, ["getwindowpid", windowId], {
      timeoutMs: INSPECT_TIMEOUT_MS,
      maxBytes: 4_096,
    })
    if (!pidResult.timedOut && pidResult.code === 0) {
      pid = parsePid(typeof pidResult.stdout === "string" ? pidResult.stdout : "")
    }
  } catch {
    pid = null
  }
  const processStartTime = pid !== null ? await readProcessStartTime(pid) : null
  const mapped = await probeMapped(ctx, decimalId, pid)

  return { title, geometry, mapped, pid, processStartTime }
}

function publicWindow(snapshot: WindowSnapshot) {
  return {
    title: snapshot.title,
    geometry: { ...snapshot.geometry },
    mapped: snapshot.mapped,
    // Only whether an owning process could be identified is reported; the
    // pid itself and any process details stay on the gateway.
    ownerProcessKnown: snapshot.pid !== null,
  }
}

/**
 * Compare the identity captured before dispatch with the one captured
 * after. A pid match with both start times readable and equal is the only
 * fully confirmed case; a pid change (or a start-time change) proves the id
 * was reused during the call. Anything unverifiable is reported as null
 * rather than claimed consistent.
 */
function identityConsistent(
  before: WindowSnapshot,
  after: WindowSnapshot | null,
): boolean | null {
  if (!after || before.pid === null || after.pid === null) return null
  if (before.pid !== after.pid) return false
  if (before.processStartTime !== null && after.processStartTime !== null) {
    return before.processStartTime === after.processStartTime
  }
  return null
}

/**
 * Submit exactly one fixed keyboard action to the already-confirmed
 * window. A zero exit from xdotool means only that xdotool submitted the
 * synthetic events to that window; applications may ignore synthetic
 * (`send_event`) input, so callers must not read this as proof the key or
 * text was performed. That distinction is carried in the result.
 */
async function dispatchKeyboard(
  ctx: Parameters<ToolDefinition["run"]>[0],
  args: string[],
): Promise<void> {
  const result = await execXdotool(ctx, args, {
    timeoutMs: DISPATCH_TIMEOUT_MS,
    maxBytes: 4_096,
  })
  if (result.timedOut) {
    throw new HomeToolError(
      "timeout",
      "Keyboard input to that desktop window timed out and may have been " +
        "submitted. Check the window before retrying.",
    )
  }
  if (result.code === 127) {
    throw unavailable(
      "xdotool is not installed on the gateway. Install xdotool locally to " +
        "use desktop_assist on this Linux X11 desktop.",
    )
  }
  if (result.code !== 0) {
    throw unavailable(
      "xdotool did not confirm submitting that keyboard input to the " +
        "configured window; it may have been partially entered. Check the " +
        "window before retrying.",
    )
  }
}

type ExecBytesFn = (
  command: string,
  args: string[],
  options?: { timeoutMs?: number; input?: string | Uint8Array; maxBytes?: number },
) => Promise<Omit<ExecResult, "stdout"> & { stdout: Buffer | Uint8Array }>

/**
 * Binary-safe exec for the screenshot. `ToolContext.exec` returns UTF-8
 * text, which would corrupt image bytes, so capture goes through the
 * bounded `execFileBytes` helper. A context-provided `execBytes` (the
 * seam tests fake) takes precedence when present; production contexts
 * without one fall back to the same bounded helper the adapters use.
 */
function resolveExecBytes(ctx: Parameters<ToolDefinition["run"]>[0]): ExecBytesFn {
  const candidate = (ctx as unknown as { execBytes?: unknown } | null | undefined)?.execBytes
  if (typeof candidate === "function") {
    return (candidate as ExecBytesFn).bind(ctx)
  }
  return execFileBytes
}

/**
 * Capture exactly the confirmed window with the fixed ImageMagick command
 * `import -silent -window <configured id> png:-`, writing PNG bytes to
 * stdout. There is deliberately no `-window root`, `-screen`, crop/resize,
 * coordinate, or interactive selection option anywhere: the validated
 * configured id is the only window that can be captured, and the capture
 * is capped at one byte above the shared 160 KiB image limit so an
 * oversized (or truncated-at-the-cap) PNG is rejected as `too_large`
 * instead of being returned. No resizing fallback is attempted.
 */
async function captureWindowScreenshot(
  ctx: Parameters<ToolDefinition["run"]>[0],
  windowId: string,
): Promise<HomeImage> {
  let result: Awaited<ReturnType<ExecBytesFn>>
  try {
    result = await resolveExecBytes(ctx)(
      "import",
      ["-silent", "-window", windowId, "png:-"],
      { timeoutMs: SCREENSHOT_TIMEOUT_MS, maxBytes: HOME_IMAGE_MAX_BYTES + 1 },
    )
  } catch {
    throw unavailable("The local ImageMagick import binary could not be run.")
  }
  if (!result || typeof result !== "object") {
    throw unavailable("The local ImageMagick import binary returned no result.")
  }
  if (result.timedOut) {
    throw new HomeToolError(
      "timeout",
      "Timed out while capturing that desktop window; no image was returned.",
    )
  }
  if (result.code === 127) {
    throw unavailable(
      "ImageMagick import is not installed on the gateway. Install " +
        "ImageMagick locally to use desktop screenshots on this Linux X11 desktop.",
    )
  }
  if (result.code !== 0) {
    throw unavailable("That desktop window could not be captured.")
  }
  const bytes = Buffer.from(
    result.stdout instanceof Uint8Array ? result.stdout : new Uint8Array(),
  )
  if (bytes.length === 0) {
    throw unavailable("That desktop window could not be captured.")
  }
  if (bytes.length > HOME_IMAGE_MAX_BYTES) {
    throw new HomeToolError(
      "too_large",
      "That desktop window's screenshot exceeds the 160 KiB image limit as a " +
        "PNG, so it was not returned. No resized or whole-desktop fallback was attempted.",
    )
  }
  try {
    return homeImage(bytes, ctx.now())
  } catch (error) {
    if (error instanceof HomeToolError && error.code === "too_large") {
      throw new HomeToolError(
        "too_large",
        "That desktop window's screenshot exceeds the 160 KiB image limit as a " +
          "PNG, so it was not returned. No resized or whole-desktop fallback was attempted.",
      )
    }
    throw unavailable("That desktop window did not return a PNG image.")
  }
}

function parseDesktopText(value: unknown): string {
  if (typeof value !== "string") {
    throw new ToolInputError("text is required for type_text and must be a string")
  }
  if (Array.from(value).length > DESKTOP_TEXT_MAX_LENGTH) {
    throw new ToolInputError(
      `text must be at most ${DESKTOP_TEXT_MAX_LENGTH} characters`,
    )
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f]/.test(value)) {
    throw new ToolInputError(
      "text must not contain control characters or newlines; type_text " +
        "cannot press Enter",
    )
  }
  if (!value.trim()) {
    throw new ToolInputError("text is required for type_text")
  }
  return value
}

export const tool: ToolDefinition = {
  name: "desktop_assist",
  title: "Assist a desktop window",
  description:
    "Inspect one owner-configured window on the gateway's local Linux X11 desktop, send it " +
    "allowlisted navigation keys / short typed text, or capture a PNG screenshot of only " +
    "that exact window. This is a write tool: keyboard input goes only to the exact " +
    "configured window via xdotool --window, never to the focused window, screen coordinates, " +
    "or a fallback target, and a screenshot is captured with ImageMagick import -window for " +
    "that window only, never the whole desktop. Supported keys are navigation only (arrows, " +
    "Tab/Shift+Tab, Escape, Page Up/Down, Home, End, space); there is no Enter, deletion, " +
    "function keys, modifier combinations, mouse, or arbitrary command. Linux X11 only: " +
    "Wayland, native macOS and Windows are not supported. A submitted result means xdotool " +
    "submitted the events to that window; the application may still ignore them, so performed " +
    "effects are never claimed as confirmed.",
  effect: "write",
  tags: ["desktop"],
  inputSchema: schema(
    {
      targetId: stringProperty(
        "Configured desktop target id, as returned by home_list_devices. The X11 window id " +
          "behind the target is owner-configured and must not be supplied.",
        { minLength: 1, maxLength: MAX_TARGET_ID_LENGTH },
      ),
      action: stringProperty(
        "inspect reports the configured window's title, geometry and mapped state without " +
          "sending input. press_key sends one allowlisted navigation key to that exact " +
          "window. type_text types short text into that exact window. screenshot captures a " +
          "PNG of only that exact window (at most 160 KiB; no whole-desktop capture).",
        { enum: [...DESKTOP_ACTIONS] },
      ),
      key: stringProperty(
        "Required only for press_key: one allowlisted navigation key. No other keys, " +
          "key combinations, repeats or keysyms are accepted.",
        { enum: [...DESKTOP_KEYS] },
      ),
      text: stringProperty(
        `Required only for type_text: at most ${DESKTOP_TEXT_MAX_LENGTH} characters, with no ` +
          "control characters or newlines (type_text cannot press Enter). The text is typed " +
          "literally after a -- separator and is never echoed in the result.",
        { minLength: 1, maxLength: DESKTOP_TEXT_MAX_LENGTH },
      ),
    },
    ["targetId", "action"],
  ),
  async run(ctx, input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new ToolInputError("arguments must be an object")
    }
    for (const key of Object.keys(input)) {
      if (!ALLOWED_INPUT_KEYS.has(key)) {
        throw new ToolInputError(
          `desktop_assist does not accept a ${key.slice(0, 60)} argument`,
        )
      }
    }

    const home = requireHome(ctx?.home)
    const targetId = str(input, "targetId", { max: MAX_TARGET_ID_LENGTH })
    const action = str(input, "action", { values: DESKTOP_ACTIONS }) as DesktopAction

    let key: DesktopKey | undefined
    let text: string | undefined
    if (action === "inspect") {
      if (present(input, "key")) {
        throw new ToolInputError("key is only valid with press_key")
      }
      if (present(input, "text")) {
        throw new ToolInputError("text is only valid with type_text")
      }
    } else if (action === "press_key") {
      if (present(input, "text")) {
        throw new ToolInputError("text is only valid with type_text")
      }
      key = str(input, "key", { values: DESKTOP_KEYS }) as DesktopKey
    } else if (action === "screenshot") {
      if (present(input, "key")) {
        throw new ToolInputError("key is only valid with press_key")
      }
      if (present(input, "text")) {
        throw new ToolInputError("text is only valid with type_text")
      }
    } else {
      if (present(input, "key")) {
        throw new ToolInputError("key is only valid with press_key")
      }
      text = parseDesktopText(input.text)
    }

    const target = requireTarget(home, targetId, "desktop")
    const windowId = typeof target.windowId === "string" ? target.windowId.trim() : ""
    if (!WINDOW_ID_PATTERN.test(windowId)) {
      // Defense in depth: the config parser already enforces this shape, but
      // a target reaching the tool by any other path must never be able to
      // steer the xdotool argument vector (e.g. with `%1` or `--help`).
      throw new HomeToolError(
        "invalid",
        "That desktop target has an invalid window ID; it was not used.",
      )
    }
    const decimalId = Number.parseInt(windowId, 16)

    assertDesktopSession()

    // Preflight: confirm the configured id still names a live, viewable
    // window and capture its live process identity before anything is sent
    // or captured. There is an unavoidable race between this check and
    // dispatch/capture (the window could close and its id be reused in
    // between); the post-check below detects a change during the call.
    const before = await inspectWindow(ctx, windowId, decimalId)

    if (action === "inspect") {
      return {
        status: "inspected",
        targetId: target.id,
        action,
        window: publicWindow(before),
      }
    }

    if (
      before.mapped !== true ||
      before.geometry.width <= 0 ||
      before.geometry.height <= 0
    ) {
      throw unavailable(
        action === "screenshot"
          ? "That desktop window is not currently mapped with a usable size, so " +
              "no screenshot was captured."
          : "That desktop window is not currently mapped with a usable size, so " +
              "no keyboard input was submitted to it.",
      )
    }

    if (action === "screenshot") {
      const image = await captureWindowScreenshot(ctx, windowId)
      let after: WindowSnapshot | null = null
      try {
        after = await inspectWindow(ctx, windowId, decimalId)
      } catch {
        after = null
      }
      const consistent = identityConsistent(before, after)
      if (consistent === false) {
        // The process behind the id changed during capture, so the image
        // may not show the window confirmed preflight. Discard it rather
        // than returning a screenshot of a different window.
        throw unavailable(
          "That desktop window's identity changed while it was being " +
            "captured, so the image was discarded.",
        )
      }
      return {
        status: "captured",
        targetId: target.id,
        action,
        image,
        identityConsistent: consistent,
        postCheck: after ? "inspected" : "unavailable",
        window: after ? publicWindow(after) : null,
      }
    }

    if (action === "press_key") {
      await dispatchKeyboard(ctx, [
        "key",
        "--window",
        windowId,
        KEYSYM_BY_KEY[key as DesktopKey],
      ])
    } else {
      // `--` ends xdotool's option parsing (it uses getopt_long_only), so
      // text such as `--file ...` or `--window ...` is typed literally
      // instead of being interpreted as xdotool options. Exactly one text
      // argument is passed, built here and never through a shell.
      await dispatchKeyboard(ctx, ["type", "--window", windowId, "--", text as string])
    }

    let after: WindowSnapshot | null = null
    try {
      after = await inspectWindow(ctx, windowId, decimalId)
    } catch {
      after = null
    }

    // Honest reporting: submitted is all xdotool's exit status can prove.
    // The window may have ignored synthetic events, so performedConfirmed
    // stays false; the typed text itself is never echoed, only its length.
    return {
      status: "submitted",
      submitted: true,
      performedConfirmed: false,
      targetId: target.id,
      action,
      ...(action === "press_key"
        ? { key }
        : { textLength: Array.from(text as string).length }),
      identityConsistent: identityConsistent(before, after),
      postCheck: after ? "inspected" : "unavailable",
      window: after ? publicWindow(after) : null,
    }
  },
}
