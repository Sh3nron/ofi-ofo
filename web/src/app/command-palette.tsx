import { useNavigate } from "react-router"
import {
  Activity,
  Bot,
  LayoutDashboard,
  MonitorSmartphone,
  Plus,
  Settings,
} from "lucide-react"
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command"

interface CommandPaletteProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

const DESTINATIONS = [
  { to: "/overview", label: "Overview", icon: LayoutDashboard },
  { to: "/agents", label: "Agents", icon: Bot },
  { to: "/devices", label: "Devices", icon: MonitorSmartphone },
  { to: "/activity", label: "Activity", icon: Activity },
  { to: "/settings", label: "Settings", icon: Settings },
]

/** ⌘K palette: every destination plus the one common creation action. */
export function CommandPalette({ open, onOpenChange }: CommandPaletteProps) {
  const navigate = useNavigate()

  function go(to: string) {
    onOpenChange(false)
    navigate(to)
  }

  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Search and commands"
      description="Jump to a screen or start a task"
      className="sheet-panel top-[14vh] max-w-[560px] translate-y-0 overflow-hidden rounded-3xl! border-glass-border p-0 text-ink sm:max-w-[560px]"
    >
      <Command className="bg-transparent">
        <CommandInput placeholder="Search agents, devices, actions…" />
        <CommandList>
          <CommandEmpty>No matches. Try a device or screen name.</CommandEmpty>
          <CommandGroup heading="Go to">
            {DESTINATIONS.map((destination) => {
              const Icon = destination.icon
              return (
                <CommandItem
                  key={destination.to}
                  value={`${destination.label} ${destination.to}`}
                  onSelect={() => go(destination.to)}
                >
                  <Icon className="size-4 text-ink-2" aria-hidden />
                  {destination.label}
                </CommandItem>
              )
            })}
          </CommandGroup>
          <CommandSeparator />
          <CommandGroup heading="Create">
            <CommandItem
              value="New Agent Create Agent"
              onSelect={() => go("/agents?new=1")}
            >
              <Plus className="size-4 text-ink-2" aria-hidden />
              New Agent
            </CommandItem>
          </CommandGroup>
        </CommandList>
      </Command>
    </CommandDialog>
  )
}
