import { useSyncExternalStore } from "react"

/**
 * Palette family choice (Violet / Neutral). Light vs dark follows the OS and
 * is applied by public/theme-init.js before first paint; this module keeps the
 * React tree in sync and gives Settings › General › Appearance a control.
 */

export type ThemeName = "violet" | "neutral"
export type ColorScheme = "light" | "dark"

export const THEME_STORAGE_KEY = "ofo.theme"

export const THEMES: ReadonlyArray<{
  value: ThemeName
  label: string
  description: string
}> = [
  {
    value: "violet",
    label: "Violet",
    description: "Violet accent with a deep purple ambient background.",
  },
  {
    value: "neutral",
    label: "Neutral",
    description: "Graphite surfaces with a restrained neutral accent.",
  },
]

const listeners = new Set<() => void>()

function readTheme(): ThemeName {
  if (typeof window === "undefined") return "violet"
  try {
    return localStorage.getItem(THEME_STORAGE_KEY) === "neutral"
      ? "neutral"
      : "violet"
  } catch {
    return "violet"
  }
}

function currentScheme(): ColorScheme {
  if (typeof window === "undefined") return "dark"
  return window.matchMedia("(prefers-color-scheme: light)").matches
    ? "light"
    : "dark"
}

let theme: ThemeName = readTheme()
let scheme: ColorScheme = currentScheme()

function emit() {
  for (const listener of listeners) listener()
}

function applyTheme(next: ThemeName) {
  theme = next
  if (typeof document !== "undefined") {
    document.documentElement.setAttribute("data-theme", next)
  }
  emit()
}

/** Set and persist the palette family. Called by the Appearance control. */
export function setTheme(next: ThemeName) {
  if (next !== "violet" && next !== "neutral") return
  try {
    localStorage.setItem(THEME_STORAGE_KEY, next)
  } catch {
    /* storage may be unavailable */
  }
  applyTheme(next)
}

export function getTheme(): ThemeName {
  return theme
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function onStorage(event: StorageEvent) {
  if (event.key !== THEME_STORAGE_KEY) return
  applyTheme(event.newValue === "neutral" ? "neutral" : "violet")
}

function onSchemeChange(event: MediaQueryListEvent) {
  scheme = event.matches ? "light" : "dark"
  if (typeof document !== "undefined" && !document.documentElement.dataset.forcedScheme) {
    document.documentElement.setAttribute("data-scheme", scheme)
  }
  emit()
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", onStorage)
  const media = window.matchMedia("(prefers-color-scheme: light)")
  if (typeof media.addEventListener === "function") {
    media.addEventListener("change", onSchemeChange)
  }
  // The boot script should already have done this; repeat defensively so a
  // delayed or cached script still results in the right palette.
  document.documentElement.setAttribute("data-theme", theme)
  if (!document.documentElement.dataset.forcedScheme) {
    document.documentElement.setAttribute("data-scheme", scheme)
  }
}

export interface ThemeState {
  theme: ThemeName
  setTheme: (next: ThemeName) => void
  /** Resolved OS appearance, read-only. Light/dark has no app toggle. */
  scheme: ColorScheme
  options: typeof THEMES
}

export function useTheme(): ThemeState {
  const current = useSyncExternalStore(
    subscribe,
    () => theme,
    () => "violet" as ThemeName
  )
  const currentColorScheme = useSyncExternalStore(
    subscribe,
    () => scheme,
    () => "dark" as ColorScheme
  )
  return {
    theme: current,
    setTheme,
    scheme: currentColorScheme,
    options: THEMES,
  }
}
