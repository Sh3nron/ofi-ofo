import {
  Boxes,
  Camera,
  FolderArchive,
  Globe,
  HardDrive,
  House,
  Image,
  Monitor,
  Printer,
  Server,
  Speaker,
  Tv,
  type LucideIcon,
} from "lucide-react"
import type { IconTone, StatusTone } from "@/components"
import type { DeviceSummaryRow } from "./api"

const ICONS: Record<string, LucideIcon> = {
  android: Tv,
  homeassistant: House,
  entity: House,
  scene: House,
  camera: Camera,
  media: Speaker,
  speaker: Speaker,
  printer: Printer,
  nas: HardDrive,
  workspace: FolderArchive,
  repo: FolderArchive,
  browser: Globe,
  desktop: Monitor,
  remote_desktop: Monitor,
  photos: Image,
  ssh: Server,
}

export function deviceIcon(kind: string): LucideIcon {
  return ICONS[kind] ?? Boxes
}

/** Icon tile accents cycle through the chart hues like the mockup cards. */
export const TILE_TONES: readonly IconTone[] = [
  "violet",
  "cyan",
  "pink",
  "amber",
]

export function deviceStatusTone(status: DeviceSummaryRow["status"]): StatusTone {
  switch (status) {
    case "online":
      return "ok"
    case "warning":
      return "warn"
    case "offline":
      return "bad"
    default:
      return "off"
  }
}

/** Sparkline colour follows the status word, never the colour alone. */
export function deviceSparkColor(status: DeviceSummaryRow["status"]): string {
  switch (status) {
    case "online":
      return "var(--ok)"
    case "warning":
      return "var(--warn)"
    case "offline":
      return "var(--danger)"
    default:
      return "var(--ink-3)"
  }
}
