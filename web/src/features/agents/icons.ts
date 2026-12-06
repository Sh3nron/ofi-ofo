import {
  Camera,
  Cpu,
  FolderKanban,
  Globe,
  HardDrive,
  House,
  Images,
  Lamp,
  Monitor,
  MonitorSmartphone,
  Network,
  Power,
  Printer,
  Server,
  Smartphone,
  Speaker,
  Tv,
} from "lucide-react"
import type { LucideIcon } from "lucide-react"
import type { IconTone } from "@/components"
import type { CatalogItem } from "./types"

interface ItemIcon {
  icon: LucideIcon
  tone: IconTone
}

/** One icon per catalog kind so rows scan by shape as well as label. */
export function itemIcon(item: Pick<CatalogItem, "kind" | "type">): ItemIcon {
  switch (item.kind) {
    case "android":
      return { icon: Smartphone, tone: "violet" }
    case "homeassistant":
      return { icon: House, tone: "cyan" }
    case "entity":
      return { icon: Lamp, tone: "cyan" }
    case "scene":
      return { icon: House, tone: "cyan" }
    case "camera":
      return { icon: Camera, tone: "cyan" }
    case "media":
      return { icon: Tv, tone: "cyan" }
    case "speaker":
      return { icon: Speaker, tone: "amber" }
    case "printer":
      return { icon: Printer, tone: "amber" }
    case "nas":
    case "workspace":
    case "repo":
      return { icon: FolderKanban, tone: "pink" }
    case "browser":
      return { icon: Globe, tone: "pink" }
    case "desktop":
      return { icon: Monitor, tone: "cyan" }
    case "remote_desktop":
      return { icon: MonitorSmartphone, tone: "cyan" }
    case "photos":
      return { icon: Images, tone: "pink" }
    case "ssh":
      return { icon: Server, tone: "neutral" }
    case "network":
      return { icon: Network, tone: "violet" }
    case "wake-on-lan":
      return { icon: Power, tone: "amber" }
    case "gateway":
      return { icon: Cpu, tone: "neutral" }
    default:
      return { icon: HardDrive, tone: "neutral" }
  }
}

const KEY_TONES: IconTone[] = ["violet", "cyan", "pink", "amber"]

/** Cycles the mockup's four key-tile tints for the agents list. */
export function keyTone(index: number): IconTone {
  return KEY_TONES[index % KEY_TONES.length] ?? "violet"
}

/** Masked key id for headers: "key_9f2a…". */
export function shortKeyId(id: string): string {
  return id.length > 12 ? `${id.slice(0, 12)}…` : id
}
