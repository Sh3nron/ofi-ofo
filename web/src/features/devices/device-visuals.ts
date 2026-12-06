import type { LucideIcon } from "lucide-react"
import {
  AppWindow,
  Camera,
  FolderGit2,
  FolderOpen,
  Globe,
  HardDrive,
  House,
  Images,
  Lamp,
  Monitor,
  Music,
  Printer,
  Server,
  Sparkles,
  Tv,
  Volume2,
} from "lucide-react"
import type { IconTone } from "@/components"
import type { DeviceStatusValue, DeviceSummaryRow, HomeTargetKind } from "./types"

export interface DeviceVisual {
  icon: LucideIcon
  tone: IconTone
}

/**
 * One icon and accent per device kind. The type label always sits beside it,
 * so the icon never has to stand alone.
 */
export function deviceVisual(kind: string): DeviceVisual {
  switch (kind) {
    case "android":
      return { icon: Tv, tone: "violet" }
    case "homeassistant":
    case "entity":
      return { icon: House, tone: "cyan" }
    case "scene":
      return { icon: Sparkles, tone: "amber" }
    case "camera":
      return { icon: Camera, tone: "violet" }
    case "media":
      return { icon: Music, tone: "pink" }
    case "speaker":
      return { icon: Volume2, tone: "amber" }
    case "printer":
      return { icon: Printer, tone: "amber" }
    case "nas":
      return { icon: HardDrive, tone: "pink" }
    case "workspace":
      return { icon: FolderOpen, tone: "pink" }
    case "repo":
      return { icon: FolderGit2, tone: "pink" }
    case "browser":
      return { icon: Globe, tone: "cyan" }
    case "photos":
      return { icon: Images, tone: "pink" }
    case "desktop":
      return { icon: AppWindow, tone: "cyan" }
    case "remote_desktop":
      return { icon: Monitor, tone: "cyan" }
    case "ssh":
      return { icon: Server, tone: "neutral" }
    default:
      return { icon: Lamp, tone: "neutral" }
  }
}

export function statusTone(status: DeviceStatusValue) {
  switch (status) {
    case "online":
      return "ok" as const
    case "warning":
      return "warn" as const
    case "offline":
      return "off" as const
    default:
      return "off" as const
  }
}

export function statusColor(status: DeviceStatusValue): string {
  switch (status) {
    case "online":
      return "var(--ok)"
    case "warning":
      return "var(--warn)"
    case "offline":
      return "var(--ink-3)"
    default:
      return "var(--chart-1)"
  }
}

/** Offline and warning devices need a look; "Configured" unknowns do not. */
export function needsAttention(row: DeviceSummaryRow): boolean {
  return row.status === "warning" || row.status === "offline"
}

export interface HomeKindMeta {
  kind: HomeTargetKind
  title: string
  description: string
}

/** The rarely used home targets, grouped under “More” in step 1. */
export const MORE_KINDS: HomeKindMeta[] = [
  {
    kind: "entity",
    title: "Smart home entity",
    description: "A light, switch, sensor or other Home Assistant entity.",
  },
  {
    kind: "scene",
    title: "Scene or script",
    description: "Run a Home Assistant scene or script.",
  },
  {
    kind: "printer",
    title: "Printer",
    description: "Print documents on a network printer.",
  },
  {
    kind: "nas",
    title: "NAS or files",
    description: "Find documents in a folder on a network drive.",
  },
  {
    kind: "camera",
    title: "Camera",
    description: "Take snapshots from a Home Assistant camera.",
  },
  {
    kind: "speaker",
    title: "Speaker",
    description: "Announce a message on Home Assistant speakers.",
  },
  {
    kind: "media",
    title: "Media player",
    description: "Play, pause and set the volume.",
  },
  {
    kind: "browser",
    title: "Browser",
    description: "Read a tab shared by the browser companion.",
  },
  {
    kind: "photos",
    title: "Photos",
    description: "Find photos in an Immich album.",
  },
  {
    kind: "repo",
    title: "Code repository",
    description: "Review a Git checkout on this computer.",
  },
  {
    kind: "workspace",
    title: "Workspace folder",
    description: "Share a folder with agents, one file at a time.",
  },
  {
    kind: "desktop",
    title: "Desktop app",
    description: "Assist with one window through the desktop companion.",
  },
  {
    kind: "android",
    title: "Android target",
    description: "Open a paired Android device through the home tools.",
  },
  {
    kind: "remote_desktop",
    title: "Remote desktop target",
    description: "Open a paired workstation through the home tools.",
  },
]

export function homeKindTitle(kind: HomeTargetKind): string {
  switch (kind) {
    case "entity":
      return "Smart home entity"
    case "scene":
      return "Scene or script"
    case "printer":
      return "Printer"
    case "nas":
      return "NAS or files"
    case "camera":
      return "Camera"
    case "speaker":
      return "Speaker"
    case "media":
      return "Media player"
    case "browser":
      return "Browser"
    case "photos":
      return "Photos"
    case "repo":
      return "Code repository"
    case "workspace":
      return "Workspace folder"
    case "desktop":
      return "Desktop app"
    case "android":
      return "Android target"
    case "remote_desktop":
      return "Remote desktop target"
  }
}

export function roleLabel(role: "operator" | "viewer"): string {
  return role === "operator" ? "Can control" : "Can view"
}
