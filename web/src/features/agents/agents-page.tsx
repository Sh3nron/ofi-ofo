import * as React from "react"
import { Link, useSearchParams } from "react-router"
import { useQueryClient } from "@tanstack/react-query"
import { Bot, KeyRound, Plus, RotateCcw } from "lucide-react"
import {
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  IconTile,
  ListGroup,
  ListRow,
  PageHeader,
  SegmentedControl,
  SkeletonList,
  StatusPill,
  toastError,
  toastInfo,
  toastSuccess,
  toastUndo,
} from "@/components"
import { api } from "@/lib/api"
import { useEventSubscription } from "@/lib/events"
import { relativeTime } from "@/lib/format"
import {
  agentQueryKeys,
  useAccessCatalog,
  useAgentAccess,
  useAgentKeys,
} from "./data"
import { keyTone } from "./icons"
import { listAccessSummary } from "./model"
import { NewAgentSheet } from "./new-agent-sheet"
import type { AccessCatalog, AgentKey } from "./types"

type ListTab = "active" | "revoked"

export function AgentsPage() {
  const queryClient = useQueryClient()
  const [searchParams, setSearchParams] = useSearchParams()
  const [tab, setTab] = React.useState<ListTab>("active")
  const [deleteTarget, setDeleteTarget] = React.useState<AgentKey | null>(null)
  const [deleting, setDeleting] = React.useState(false)
  const keys = useAgentKeys()
  const catalog = useAccessCatalog()

  const newOpen = searchParams.get("new") === "1"

  // The shared SSE hook already invalidates ["agents"]; this subscription keeps
  // the list in step even if a future listener replaces that default.
  useEventSubscription("keys", () => {
    void queryClient.invalidateQueries({ queryKey: ["agents"] })
  })

  function setNewOpen(open: boolean) {
    const next = new URLSearchParams(searchParams)
    if (open) next.set("new", "1")
    else next.delete("new")
    setSearchParams(next, { replace: true })
  }

  const agents = keys.data ?? []
  const active = agents.filter((key) => !key.revokedAt)
  const revoked = agents.filter((key) => key.revokedAt)

  async function restore(key: AgentKey) {
    try {
      await api.patch(`/api/keys/${key.id}`, { revoked: false })
      await queryClient.invalidateQueries({ queryKey: ["agents"] })
      toastUndo(`Restored “${key.name}”.`, {
        description: "The key works again.",
        onUndo: async () => {
          try {
            await api.patch(`/api/keys/${key.id}`, { revoked: true })
            await queryClient.invalidateQueries({ queryKey: ["agents"] })
            toastInfo(`“${key.name}” is revoked again.`)
          } catch (caught) {
            toastError(
              "Couldn't undo the restore.",
              caught instanceof Error ? caught.message : undefined
            )
          }
        },
      })
    } catch (caught) {
      toastError(
        "Couldn't restore the agent.",
        caught instanceof Error ? caught.message : undefined
      )
    }
  }

  async function deletePermanently() {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      await api.delete(`/api/keys/${deleteTarget.id}/permanent`)
      const deletedId = deleteTarget.id
      setDeleteTarget(null)
      queryClient.setQueryData<AgentKey[]>(
        agentQueryKeys.list,
        (current) => current?.filter((key) => key.id !== deletedId)
      )
      queryClient.removeQueries({ queryKey: agentQueryKeys.access(deletedId) })
      await queryClient.invalidateQueries({ queryKey: agentQueryKeys.list })
      void queryClient.invalidateQueries({ queryKey: agentQueryKeys.catalog })
      toastSuccess(`“${deleteTarget.name}” deleted permanently.`)
    } catch (caught) {
      toastError(
        "Couldn't delete the agent.",
        caught instanceof Error ? caught.message : undefined
      )
    } finally {
      setDeleting(false)
    }
  }

  const emptyActive = (
    <EmptyState
      icon={Bot}
      title={agents.length === 0 ? "No agents yet" : "No active agents"}
      description="Agents use a key to reach your devices."
      action={
        <Button variant="primary" onClick={() => setNewOpen(true)}>
          <Plus className="size-4" aria-hidden />
          New Agent
        </Button>
      }
    />
  )

  return (
    <>
      <PageHeader
        title="Agents"
        subtitle="Apps and scripts that can use your devices. Each has its own key."
        actions={
          <>
            <SegmentedControl<ListTab>
              aria-label="Show agents"
              options={[
                { value: "active", label: `Active ${active.length}` },
                { value: "revoked", label: `Revoked ${revoked.length}` },
              ]}
              value={tab}
              onValueChange={setTab}
            />
            <Button variant="primary" onClick={() => setNewOpen(true)}>
              <Plus className="size-4" aria-hidden />
              New Agent
            </Button>
          </>
        }
      />

      {keys.isPending ? (
        <SkeletonList rows={4} />
      ) : keys.isError ? (
        <Card padding="none">
          <EmptyState
            icon={Bot}
            tone="danger"
            title="Couldn't load agents"
            description={keys.error.message}
            action={
              <Button variant="outline" onClick={() => void keys.refetch()}>
                Try Again
              </Button>
            }
          />
        </Card>
      ) : tab === "active" ? (
        active.length === 0 ? (
          <Card padding="none">{emptyActive}</Card>
        ) : (
          <ListGroup label="Active agents">
            {active.map((key, index) => (
              <AgentRow
                key={key.id}
                agent={key}
                index={index}
                catalog={catalog.data}
              />
            ))}
          </ListGroup>
        )
      ) : revoked.length === 0 ? (
        <Card padding="none">
          <EmptyState
            icon={RotateCcw}
            title="No revoked agents"
            description="Agents you revoke appear here so you can restore them."
            action={
              <Button variant="outline" onClick={() => setTab("active")}>
                View Active
              </Button>
            }
          />
        </Card>
      ) : (
        <ListGroup label="Revoked agents">
          {revoked.map((key, index) => (
            <RevokedRow
              key={key.id}
              agent={key}
              index={index}
              catalog={catalog.data}
              onRestore={() => void restore(key)}
              onDelete={() => setDeleteTarget(key)}
            />
          ))}
        </ListGroup>
      )}

      <NewAgentSheet
        open={newOpen}
        onOpenChange={(open) => {
          if (!open) setNewOpen(false)
        }}
      />

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null)
        }}
        title={
          deleteTarget
            ? `Delete “${deleteTarget.name}” permanently?`
            : "Delete this agent permanently?"
        }
        message="This removes the key and its device access. It can't be undone."
        confirmLabel="Delete Permanently"
        onConfirm={() => void deletePermanently()}
        loading={deleting}
      />
    </>
  )
}

function usedLabel(agent: AgentKey): string {
  return agent.lastUsedAt
    ? `Used ${relativeTime(agent.lastUsedAt)}`
    : "Never used"
}

function AgentRow({
  agent,
  index,
  catalog,
}: {
  agent: AgentKey
  index: number
  catalog: AccessCatalog | undefined
}) {
  const access = useAgentAccess(agent.id)
  return (
    <ListRow
      to={`/agents/${agent.id}`}
      leading={<IconTile icon={KeyRound} tone={keyTone(index)} />}
      title={agent.name}
      subtitle={listAccessSummary(access.data, catalog)}
      trailing={
        <>
          <StatusPill tone="ok">Active</StatusPill>
          <span className="hidden min-w-[104px] text-right text-small text-ink-2 sm:inline">
            {usedLabel(agent)}
          </span>
        </>
      }
    />
  )
}

function RevokedRow({
  agent,
  index,
  catalog,
  onRestore,
  onDelete,
}: {
  agent: AgentKey
  index: number
  catalog: AccessCatalog | undefined
  onRestore: () => void
  onDelete: () => void
}) {
  // Revoked rows keep their last known access summary; a fresh page load uses
  // the key's role instead of asking for access that is about to be deleted.
  const access = useAgentAccess(agent.id, false)
  const summary = access.data
    ? listAccessSummary(access.data, catalog)
    : "Access is kept while revoked"
  return (
    <div className="flex flex-wrap items-center gap-3 border-t border-line px-4 py-3.5 first:border-t-0 sm:px-5">
      <IconTile icon={KeyRound} tone={keyTone(index)} />
      <div className="min-w-0 flex-1">
        <Link
          to={`/agents/${agent.id}`}
          className="block truncate font-[650] text-ink hover:underline"
        >
          {agent.name}
        </Link>
        <div className="truncate text-small text-ink-2">{summary}</div>
      </div>
      <StatusPill tone="off">Revoked</StatusPill>
      <div className="flex items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          onClick={onRestore}
          aria-label={`Restore ${agent.name}`}
        >
          Restore
        </Button>
        <Button
          variant="danger"
          size="sm"
          onClick={onDelete}
          aria-label={`Delete ${agent.name} permanently`}
        >
          Delete Permanently…
        </Button>
      </div>
    </div>
  )
}
