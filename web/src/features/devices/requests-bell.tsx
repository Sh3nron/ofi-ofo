import * as React from "react"
import { Link } from "react-router"
import { useQueryClient } from "@tanstack/react-query"
import { Bell, FileText, Inbox } from "lucide-react"
import {
  Button,
  IconTile,
  Popover,
  PopoverContent,
  PopoverTrigger,
  StatusPill,
  toastError,
  toastSuccess,
} from "@/components"
import { api } from "@/lib/api"
import { relativeTime } from "@/lib/format"
import { useWorkspaceRequests } from "./api"
import { uploadWorkspaceFile } from "./upload"
import { messageOf } from "./form-utils"
import type { WorkspaceRequestView } from "./types"

/**
 * Requests bell for every page: a live pending count that opens a glass
 * popover with Deny and Allow Once. Allowing asks for the file to share, since
 * a workspace request is a request for one specific file.
 */
export function RequestsBell() {
  const requests = useWorkspaceRequests()
  const [open, setOpen] = React.useState(false)
  const list = requests.data?.requests ?? []
  const count = list.length

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="glass relative grid size-11 flex-none place-items-center rounded-full text-ink-2 transition-colors hover:bg-ink/6 hover:text-ink focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:outline-none aria-expanded:bg-ink/6 aria-expanded:text-ink"
          aria-label={
            count > 0 ? `Requests, ${count} waiting` : "Requests, none waiting"
          }
          aria-haspopup="dialog"
        >
          <Bell className="size-[18px]" aria-hidden />
          {count > 0 ? (
            <span
              aria-hidden
              className="num absolute -top-0.5 -right-0.5 grid h-5 min-w-5 place-items-center rounded-full bg-brand px-1 text-xs leading-none font-bold text-on-accent"
            >
              {count > 9 ? "9+" : count}
            </span>
          ) : null}
        </button>
      </PopoverTrigger>

      <PopoverContent width="lg" className="max-w-[calc(100vw-2rem)] p-4">
        <div className="flex items-center gap-2">
          <h2 className="text-headline font-[650] text-ink">Requests</h2>
          {count > 0 ? (
            <StatusPill tone="warn" dot={false}>
              {count} waiting
            </StatusPill>
          ) : null}
          <Link
            to="/requests"
            onClick={() => setOpen(false)}
            className="ml-auto text-caption font-semibold text-brand-2 hover:text-ink"
          >
            See all
          </Link>
        </div>

        {requests.isError ? (
          <div className="rounded-2xl border border-line bg-surface-2/40 px-4 py-5 text-center">
            <p className="text-small font-semibold text-ink">
              Requests aren’t available right now.
            </p>
            <p className="mt-1 text-caption text-ink-2">
              {messageOf(requests.error)}
            </p>
          </div>
        ) : list.length === 0 ? (
          <div className="grid place-items-center px-4 py-7 text-center">
            <IconTile icon={Inbox} tone="neutral" size="md" />
            <p className="mt-3 text-small font-semibold text-ink">
              Nothing waiting.
            </p>
            <p className="mt-1 text-caption text-ink-2">
              File requests from agents appear here.
            </p>
          </div>
        ) : (
          <div className="grid gap-2.5">
            {list.map((request, index) => (
              <RequestRow
                key={request.requestId}
                request={request}
                index={index}
                onDone={() => setOpen(false)}
              />
            ))}
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}

function RequestRow({
  request,
  index,
  onDone,
}: {
  request: WorkspaceRequestView
  index: number
  onDone: () => void
}) {
  const queryClient = useQueryClient()
  const fileRef = React.useRef<HTMLInputElement>(null)
  const [busy, setBusy] = React.useState<"deny" | "allow" | null>(null)

  async function deny() {
    setBusy("deny")
    try {
      await api.post(
        `/api/workspace/requests/${encodeURIComponent(request.requestId)}/deny`,
        {}
      )
      await queryClient.invalidateQueries({ queryKey: ["requests"] })
      toastSuccess("Request denied.")
    } catch (error) {
      toastError("Couldn’t deny the request.", messageOf(error))
    } finally {
      setBusy(null)
    }
  }

  async function allow(file: File) {
    setBusy("allow")
    try {
      const artifact = await uploadWorkspaceFile(file, request.requestId)
      await api.post(
        `/api/workspace/requests/${encodeURIComponent(request.requestId)}/approve`,
        { artifactId: artifact.artifactId }
      )
      await queryClient.invalidateQueries({ queryKey: ["requests"] })
      toastSuccess(
        `Shared “${artifact.name}”.`,
        `${request.requestedBy} can use it once.`
      )
      onDone()
    } catch (error) {
      toastError("Couldn’t share that file.", messageOf(error))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="rounded-2xl border border-line bg-surface-2/45 p-3.5">
      <div className="flex items-start gap-3">
        <IconTile
          icon={FileText}
          tone={index % 2 === 0 ? "violet" : "pink"}
          size="md"
        />
        <div className="min-w-0 flex-1">
          <p className="text-small font-semibold text-ink">
            {request.requestedBy} wants to read
          </p>
          <p className="mono mt-0.5 break-words text-ink-2">{request.message}</p>
          <p className="mt-1 text-caption text-ink-3">
            {relativeTime(request.createdAt)} ·{" "}
            {request.targetName ?? request.targetId}
          </p>
        </div>
      </div>

      <div className="mt-3 flex items-center justify-end gap-2">
        <input
          ref={fileRef}
          type="file"
          className="sr-only"
          aria-label={`File to share with ${request.requestedBy}`}
          onChange={(event) => {
            const file = event.target.files?.[0]
            event.target.value = ""
            if (file) void allow(file)
          }}
        />
        <Button
          size="sm"
          variant="outline"
          onClick={() => void deny()}
          loading={busy === "deny"}
          disabled={busy !== null}
        >
          Deny
        </Button>
        <Button
          size="sm"
          variant="primary"
          onClick={() => fileRef.current?.click()}
          loading={busy === "allow"}
          disabled={busy !== null}
          title="Choose a file to share once"
        >
          Allow Once
        </Button>
      </div>
    </div>
  )
}
