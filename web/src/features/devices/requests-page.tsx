import * as React from "react"
import { Link } from "react-router"
import { useQueryClient } from "@tanstack/react-query"
import { FileText, Inbox } from "lucide-react"
import {
  Button,
  Card,
  EmptyState,
  Field,
  FieldGroup,
  IconTile,
  PageHeader,
  SkeletonList,
  StatusPill,
  toastError,
  toastSuccess,
} from "@/components"
import { api } from "@/lib/api"
import { formatBytes, relativeTime } from "@/lib/format"
import { useWorkspaceRequests } from "./api"
import { messageOf } from "./form-utils"
import { uploadWorkspaceFile } from "./upload"
import type { WorkspaceArtifactView, WorkspaceRequestView } from "./types"

export function RequestsPage() {
  const requests = useWorkspaceRequests()
  const list = requests.data?.requests ?? []

  return (
    <>
      <PageHeader
        title="Requests"
        subtitle="Workspace files your agents are waiting to use."
      >
        {list.length > 0 ? (
          <div className="mt-3">
            <StatusPill tone="warn" dot={false}>
              {list.length} waiting
            </StatusPill>
          </div>
        ) : null}
      </PageHeader>

      {requests.isLoading ? (
        <SkeletonList rows={3} />
      ) : requests.isError ? (
        <Card padding="none">
          <EmptyState
            icon={Inbox}
            title="Couldn’t load requests"
            description={messageOf(requests.error)}
            action={
              <Button variant="outline" onClick={() => void requests.refetch()}>
                Try Again
              </Button>
            }
          />
        </Card>
      ) : list.length === 0 ? (
        <Card padding="none">
          <EmptyState
            icon={Inbox}
            title="No requests waiting"
            description="When an agent asks for a workspace file, it appears here so you can share one file at a time."
            action={
              <Button asChild variant="outline">
                <Link to="/agents">See Agents</Link>
              </Button>
            }
          />
        </Card>
      ) : (
        <div className="grid gap-4 fade-in">
          {list.map((request, index) => (
            <RequestCard key={request.requestId} request={request} index={index} />
          ))}
        </div>
      )}
    </>
  )
}

function RequestCard({
  request,
  index,
}: {
  request: WorkspaceRequestView
  index: number
}) {
  const queryClient = useQueryClient()
  const [file, setFile] = React.useState<File | null>(null)
  const [path, setPath] = React.useState("")
  const [fileError, setFileError] = React.useState<string | null>(null)
  const [pathError, setPathError] = React.useState<string | null>(null)
  const [rowError, setRowError] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState<"allow" | "path" | "deny" | null>(null)
  const fileInput = React.useRef<HTMLInputElement>(null)

  async function refresh() {
    await queryClient.invalidateQueries({ queryKey: ["requests"] })
  }

  async function allowFile() {
    if (!file) {
      setFileError("Choose a file to share with this agent.")
      fileInput.current?.focus()
      return
    }
    setFileError(null)
    setRowError(null)
    setBusy("allow")
    try {
      const artifact = await uploadWorkspaceFile(file, request.requestId)
      await approve({ artifactId: artifact.artifactId }, artifact)
    } catch (error) {
      setRowError(messageOf(error))
    } finally {
      setBusy(null)
    }
  }

  async function allowPath() {
    const relativePath = path.trim()
    if (!relativePath) {
      setPathError("Enter a path relative to the workspace folder.")
      return
    }
    setPathError(null)
    setRowError(null)
    setBusy("path")
    try {
      const result = await api.post<{
        request: WorkspaceArtifactView & { requestId: string }
      }>(
        `/api/workspace/requests/${encodeURIComponent(request.requestId)}/approve`,
        { relativePath }
      )
      const approved = result.request
      toastSuccess(
        `Shared “${approved.name}”.`,
        `${formatBytes(approved.size)} was approved for ${request.requestedBy}.`
      )
      await refresh()
    } catch (error) {
      setRowError(messageOf(error))
    } finally {
      setBusy(null)
    }
  }

  async function approve(
    body: { artifactId: string },
    artifact: WorkspaceArtifactView
  ) {
    await api.post(
      `/api/workspace/requests/${encodeURIComponent(request.requestId)}/approve`,
      body
    )
    toastSuccess(
      `Shared “${artifact.name}”.`,
      `${formatBytes(artifact.size)} was approved for ${request.requestedBy}.`
    )
    await refresh()
  }

  async function deny() {
    setRowError(null)
    setBusy("deny")
    try {
      await api.post(
        `/api/workspace/requests/${encodeURIComponent(request.requestId)}/deny`,
        {}
      )
      toastSuccess("Request denied.")
      await refresh()
    } catch (error) {
      toastError("Couldn’t deny the request.", messageOf(error))
    } finally {
      setBusy(null)
    }
  }

  return (
    <Card className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start gap-3.5">
        <IconTile
          icon={FileText}
          tone={index % 2 === 0 ? "violet" : "pink"}
          size="md"
        />
        <div className="min-w-0 flex-1">
          <p className="text-headline font-[650] text-ink">
            {request.requestedBy}{" "}
            <span className="font-[550] text-ink-2">wants to read</span>
          </p>
          <p className="mono mt-1 break-words text-ink-2">{request.message}</p>
          <p className="mt-1.5 text-caption text-ink-3">
            {relativeTime(request.createdAt)} ·{" "}
            {request.targetName ?? request.targetId}
            {request.hasRoot ? " · folder available" : ""}
          </p>
        </div>
      </div>

      <div className="grid gap-4 border-t border-line pt-4 lg:grid-cols-2">
        <FieldGroup label="Share a file" error={fileError ?? undefined}>
          <input
            ref={fileInput}
            type="file"
            className="sr-only"
            aria-label={`File to share with ${request.requestedBy}`}
            onChange={(event) => {
              setFile(event.target.files?.[0] ?? null)
              setFileError(null)
            }}
          />
          <div className="flex flex-wrap items-center gap-2.5">
            <Button
              variant="outline"
              size="sm"
              onClick={() => fileInput.current?.click()}
            >
              Choose File…
            </Button>
            <span className="min-w-0 truncate text-caption text-ink-2">
              {file ? `${file.name} · ${formatBytes(file.size)}` : "No file chosen"}
            </span>
          </div>
        </FieldGroup>

        {request.hasRoot ? (
          <Field
            label="Or share a path"
            value={path}
            onChange={(event) => setPath(event.target.value)}
            placeholder="docs/invoice.pdf"
            error={pathError ?? undefined}
            hint={`Relative to the ${request.targetName ?? "workspace"} folder.`}
            autoComplete="off"
          />
        ) : null}
      </div>

      {rowError ? (
        <p role="alert" className="text-caption text-danger-ink">
          {rowError}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button
          size="sm"
          variant="outline"
          onClick={() => void deny()}
          loading={busy === "deny"}
          disabled={busy !== null}
        >
          Deny
        </Button>
        {request.hasRoot ? (
          <Button
            size="sm"
            variant="outline"
            onClick={() => void allowPath()}
            loading={busy === "path"}
            disabled={busy !== null}
          >
            Share Path
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="primary"
          onClick={() => void allowFile()}
          loading={busy === "allow"}
          disabled={busy !== null}
        >
          Allow Once
        </Button>
      </div>
    </Card>
  )
}
