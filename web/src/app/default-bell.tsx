import { Link } from "react-router"
import { Bell } from "lucide-react"
import { usePendingRequestsCount } from "@/lib/queries"
import { useAppChrome } from "./chrome-context"

/**
 * Plain Requests bell: a link to /requests with the pending count. The
 * Devices feature replaces it by exporting `RequestsBell` from its index.
 */
export function DefaultRequestsBell() {
  const chrome = useAppChrome()
  const pending = usePendingRequestsCount()
  const badge = chrome.badge ?? pending.count
  return (
    <Link
      to="/requests"
      className="glass relative grid size-11 place-items-center rounded-full text-ink-2 transition-colors hover:bg-ink/6 hover:text-ink"
      aria-label={badge > 0 ? `Requests, ${badge} waiting` : "Requests, none waiting"}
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
  )
}
