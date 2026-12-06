import * as React from "react"
import { Link, NavLink, useLocation, useNavigate } from "react-router"
import {
  Bell,
  LogOut,
  Search,
  Settings,
  Sparkles,
} from "lucide-react"
import { cn } from "@/lib/utils"
import { api, clearSessionExpired } from "@/lib/api"
import { initials } from "@/lib/format"
import { useSessionInfo, usePendingRequestsCount } from "@/lib/queries"
import { queryClient } from "@/lib/query"
import { toastError } from "@/components/toast"
import { useAppChrome } from "./chrome-context"
import { CommandPalette } from "./command-palette"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"

const NAV = [
  { to: "/overview", label: "Overview", match: ["/overview"] },
  { to: "/agents", label: "Agents", match: ["/agents"] },
  { to: "/devices", label: "Devices", match: ["/devices", "/requests"] },
  { to: "/activity", label: "Activity", match: ["/activity"] },
  { to: "/settings", label: "Settings", match: ["/settings"] },
]

export function Brand() {
  return (
    <Link
      to="/overview"
      className="flex flex-none items-center gap-2.5 text-[19px] font-bold tracking-tight text-ink"
      aria-label="OFI OFO — Overview"
    >
      <span
        aria-hidden
        className="grid size-[30px] place-items-center rounded-[9px]"
        style={{
          background:
            "linear-gradient(135deg, var(--chart-1), var(--chart-3))",
        }}
      >
        <svg viewBox="0 0 24 24" className="size-[18px]" fill="none">
          <circle cx="12" cy="12" r="6.5" stroke="var(--on-accent)" strokeWidth="2.4" />
          <path
            d="M12 3.5v17"
            stroke="var(--on-accent)"
            strokeWidth="2.4"
            strokeLinecap="round"
          />
        </svg>
      </span>
      OFI OFO
    </Link>
  )
}

function useActive(pathname: string, match: string[]) {
  return match.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  )
}

export function TopBar() {
  const location = useLocation()
  const navigate = useNavigate()
  const chrome = useAppChrome()
  const [paletteOpen, setPaletteOpen] = React.useState(false)
  const session = useSessionInfo()
  const pending = usePendingRequestsCount()
  const badge = chrome.badge ?? pending.count
  const initial = session.data?.username ? initials(session.data.username) : "O"

  React.useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault()
        setPaletteOpen((open) => !open)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  async function signOut() {
    try {
      await api.post("/api/logout")
      clearSessionExpired()
      queryClient.clear()
      navigate("/signin", { replace: true })
    } catch (error) {
      toastError(
        "Couldn't sign out.",
        error instanceof Error ? error.message : "Try again in a moment."
      )
    }
  }

  return (
    <>
      <header className="mb-6 flex flex-wrap items-center gap-2.5 xl:gap-5">
        <Brand />

        <nav
          className="glass order-3 flex w-full gap-1 overflow-x-auto rounded-full p-1.5 lg:order-none lg:ml-2 lg:w-auto"
          aria-label="Main"
        >
          {NAV.map((item) => {
            const active = useActive(location.pathname, item.match)
            return (
              <NavLink
                key={item.to}
                to={item.to}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "flex-none rounded-full px-4 py-2 text-sm font-[550] whitespace-nowrap transition-colors",
                  active
                    ? "bg-ink font-[650] text-background"
                    : "text-ink-2 hover:bg-ink/5 hover:text-ink"
                )}
              >
                {item.label}
              </NavLink>
            )
          })}
        </nav>

        <div className="ml-auto flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => setPaletteOpen(true)}
            className="glass hidden h-11 w-[340px] items-center gap-2.5 rounded-full border-line px-4 text-left text-sm text-ink-3 transition-colors hover:text-ink-2 xl:flex"
            aria-label="Search agents, devices and actions (Command K)"
            aria-haspopup="dialog"
          >
            <Search className="size-4 flex-none" aria-hidden />
            <span className="truncate">Search agents, devices, actions…</span>
            <kbd className="ml-auto flex-none rounded-md border border-line-2 px-1.5 py-0.5 text-[11px] font-semibold text-ink-2">
              ⌘K
            </kbd>
          </button>

          <button
            type="button"
            onClick={() => setPaletteOpen(true)}
            className="glass grid size-11 place-items-center rounded-full text-ink-2 transition-colors hover:text-ink xl:hidden"
            aria-label="Search (Command K)"
            aria-haspopup="dialog"
          >
            <Search className="size-[18px]" aria-hidden />
          </button>

          {chrome.bell ?? (
            <Link
              to="/requests"
              className="glass relative grid size-11 place-items-center rounded-full text-ink-2 transition-colors hover:bg-ink/6 hover:text-ink"
              aria-label={
                badge > 0
                  ? `Requests, ${badge} waiting`
                  : "Requests, none waiting"
              }
            >
              <Bell className="size-[18px]" aria-hidden />
              {badge > 0 ? (
                <span
                  aria-hidden
                  className="absolute -top-0.5 -right-0.5 grid h-[18px] min-w-[18px] place-items-center rounded-full bg-brand px-1 text-[11px] leading-none font-bold text-on-accent"
                >
                  {badge > 9 ? "9+" : badge}
                </span>
              ) : null}
            </Link>
          )}

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="grid size-11 flex-none place-items-center rounded-full border-2 border-ink/20 font-bold text-ink transition-opacity hover:opacity-90"
                style={{
                  background:
                    "linear-gradient(135deg, var(--chart-1), var(--chart-2))",
                }}
                aria-label={`Account menu for ${session.data?.username ?? "the owner"}`}
              >
                <span className="text-[15px] text-on-accent">{initial}</span>
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              sideOffset={8}
              className="popover-panel w-60 rounded-2xl border-glass-border p-1.5 text-ink"
            >
              <DropdownMenuLabel className="px-2.5 py-2 text-caption font-normal text-ink-2">
                Signed in as{" "}
                <span className="font-semibold text-ink">
                  {session.data?.username ?? "owner"}
                </span>
              </DropdownMenuLabel>
              <DropdownMenuSeparator className="bg-line" />
              <DropdownMenuItem
                onSelect={() => navigate("/settings/account")}
                className="gap-2 rounded-xl px-2.5 py-2 text-sm focus:bg-surface-3"
              >
                <Sparkles className="size-4 text-ink-2" aria-hidden />
                Setup guide
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => navigate("/settings")}
                className="gap-2 rounded-xl px-2.5 py-2 text-sm focus:bg-surface-3"
              >
                <Settings className="size-4 text-ink-2" aria-hidden />
                Settings
              </DropdownMenuItem>
              <DropdownMenuSeparator className="bg-line" />
              <DropdownMenuItem
                onSelect={() => void signOut()}
                className="gap-2 rounded-xl px-2.5 py-2 text-sm text-danger-ink focus:bg-danger-bg focus:text-danger-ink"
              >
                <LogOut className="size-4" aria-hidden />
                Sign Out
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </header>

      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} />
    </>
  )
}
