import * as React from "react"
import { useNavigate, useParams, useSearchParams } from "react-router"
import { useQueryClient } from "@tanstack/react-query"
import {
  Activity as ActivityIcon,
  Bot,
  KeyRound,
  Pencil,
  RotateCcw,
  TriangleAlert,
  Wrench,
} from "lucide-react"
import {
  ActivityAreaChart,
  Button,
  Card,
  CardHeader,
  ConfirmDialog,
  EmptyState,
  IconTile,
  Input,
  ListGroup,
  ListRow,
  PageHeader,
  SaveBar,
  Sheet,
  SkeletonChart,
  SkeletonList,
  SkeletonPage,
  Sparkline,
  StatusPill,
  toastError,
  toastInfo,
  toastSuccess,
  toastUndo,
  type ActivityPoint,
} from "@/components"
import { api, ApiError } from "@/lib/api"
import {
  countLabel,
  formatDate,
  formatDateTime,
  formatDuration,
  formatNumber,
  relativeTime,
} from "@/lib/format"
import { cn } from "@/lib/utils"
import { AccessEditor } from "./access-editor"
import { AgentReadyPanel, ConnectSnippets } from "./agent-ready"
import {
  agentQueryKeys,
  applyAccessRevision,
  findAgent,
  useAccessCatalog,
  useAgentAccess,
  useAgentAudit,
  useAgentKeys,
  useAgentStats,
} from "./data"
import { keyTone, shortKeyId } from "./icons"
import {
  countChanges,
  describeChanges,
  draftFromAccess,
  toAccessBody,
  toolTitleMap,
  type AccessDraft,
} from "./model"
import type {
  AccessBody,
  AccessCatalog,
  ActivityStats,
  AgentKey,
  AuditEntry,
  KeyAccess,
  RotateKeyResponse,
} from "./types"

type TabKey = "access" | "activity" | "key"

const TABS: ReadonlyArray<{ key: TabKey; label: string }> = [
  { key: "access", label: "Access" },
  { key: "activity", label: "Activity" },
  { key: "key", label: "Key & Connect" },
]

/**
 * One agent: rename, edit its access with a consequence sentence, read its
 * activity, and manage the key. Access changes are local until SaveBar.
 */
export function AgentDetailPage() {
  const { id = "" } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [searchParams, setSearchParams] = useSearchParams()
  const keys = useAgentKeys()
  const agent = findAgent(keys.data, id)
  const catalog = useAccessCatalog()
  // Do not ask for access of a key that is not in the list: a deep link to a
  // deleted agent should show the not-found state, not a 404 in the console.
  const access = useAgentAccess(id, Boolean(agent))
  const stats = useAgentStats(id, Boolean(agent))

  const tabParam = searchParams.get("tab")
  const tab: TabKey =
    tabParam === "activity" || tabParam === "key" ? tabParam : "access"
  const audit = useAgentAudit(id, Boolean(agent) && tab === "activity")

  const revoked = Boolean(agent?.revokedAt)

  const savedDraft = React.useMemo(
    () =>
      access.data && catalog.data
        ? draftFromAccess(access.data, catalog.data)
        : null,
    [access.data, catalog.data]
  )
  const [edited, setEdited] = React.useState<AccessDraft | null>(null)
  const [draftOwner, setDraftOwner] = React.useState(id)
  const draft = edited ?? savedDraft
  const changes =
    savedDraft && draft && catalog.data
      ? countChanges(savedDraft, draft, catalog.data)
      : 0
  const dirty = changes > 0
  const consequence =
    savedDraft && draft && catalog.data && agent
      ? describeChanges(savedDraft, draft, catalog.data, agent.name)
      : ""

  const guard = useUnsavedGuard(dirty)
  const [saving, setSaving] = React.useState(false)
  const [conflict, setConflict] = React.useState<string | null>(null)
  const [replaceOpen, setReplaceOpen] = React.useState(false)
  const [revokeOpen, setRevokeOpen] = React.useState(false)
  const [rotatedToken, setRotatedToken] = React.useState<string | null>(null)

  // A different agent id means a different edit session (React's key-less
  // equivalent: adjust state during render instead of an effect).
  if (draftOwner !== id) {
    setDraftOwner(id)
    setEdited(null)
    setConflict(null)
    setRotatedToken(null)
  }

  function selectTab(next: TabKey) {
    const params = new URLSearchParams(searchParams)
    if (next === "access") params.delete("tab")
    else params.set("tab", next)
    setSearchParams(params, { replace: true })
  }

  function reloadAccess() {
    setConflict(null)
    setEdited(null)
    void access.refetch()
    void catalog.refetch()
  }

  async function saveAccess() {
    if (!agent || !catalog.data || !savedDraft || !draft) return
    setSaving(true)
    setConflict(null)
    const previousBody: AccessBody = toAccessBody(savedDraft, catalog.data)
    const sentence = describeChanges(
      savedDraft,
      draft,
      catalog.data,
      agent.name
    )
    try {
      const body: AccessBody = {
        ...toAccessBody(draft, catalog.data),
        homeRevision: catalog.data.revision.home,
        sshRevision: catalog.data.revision.ssh,
      }
      const response = await api.put<{ key: AgentKey; access: KeyAccess }>(
        `/api/keys/${agent.id}/access`,
        body
      )
      queryClient.setQueryData(agentQueryKeys.access(agent.id), response.access)
      applyAccessRevision(queryClient, response.access.revision)
      setEdited(null)
      await queryClient.invalidateQueries({ queryKey: agentQueryKeys.list })
      void queryClient.invalidateQueries({ queryKey: ["agent-access"] })
      toastUndo("Access saved.", {
        description: sentence,
        onUndo: async () => {
          try {
            const undone = await api.put<{ key: AgentKey; access: KeyAccess }>(
              `/api/keys/${agent.id}/access`,
              previousBody
            )
            queryClient.setQueryData(
              agentQueryKeys.access(agent.id),
              undone.access
            )
            applyAccessRevision(queryClient, undone.access.revision)
            setEdited(null)
            await queryClient.invalidateQueries({
              queryKey: agentQueryKeys.list,
            })
            toastInfo("Change undone.")
          } catch (caught) {
            toastError(
              "Couldn't undo the change.",
              caught instanceof Error ? caught.message : undefined
            )
          }
        },
      })
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409) {
        setConflict(caught.message)
      } else {
        toastError(
          "Couldn't save the access.",
          caught instanceof Error ? caught.message : undefined
        )
      }
    } finally {
      setSaving(false)
    }
  }

  async function restoreAgent() {
    if (!agent) return
    try {
      await api.patch(`/api/keys/${agent.id}`, { revoked: false })
      await queryClient.invalidateQueries({ queryKey: ["agents"] })
      toastUndo(`Restored “${agent.name}”.`, {
        description: "The key works again.",
        onUndo: async () => {
          try {
            await api.patch(`/api/keys/${agent.id}`, { revoked: true })
            await queryClient.invalidateQueries({ queryKey: ["agents"] })
            toastInfo(`“${agent.name}” is revoked again.`)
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

  if (keys.isPending) {
    return <SkeletonPage />
  }

  if (keys.isError) {
    return (
      <>
        <PageHeader title="Agent" back={{ to: "/agents", label: "Agents" }} />
        <Card padding="none">
          <EmptyState
            icon={Bot}
            tone="danger"
            title="Couldn't load this agent"
            description={keys.error.message}
            action={
              <Button variant="outline" onClick={() => void keys.refetch()}>
                Try Again
              </Button>
            }
          />
        </Card>
      </>
    )
  }

  if (!agent) {
    return (
      <>
        <PageHeader title="Agent" back={{ to: "/agents", label: "Agents" }} />
        <Card padding="none">
          <EmptyState
            icon={Bot}
            title="That agent doesn't exist"
            description="It may have been deleted permanently. The list has everything that is left."
            action={
              <Button variant="outline" onClick={() => navigate("/agents")}>
                Back to Agents
              </Button>
            }
          />
        </Card>
      </>
    )
  }

  if (access.isError || catalog.isError) {
    const message =
      (access.error instanceof Error ? access.error.message : null) ??
      (catalog.error instanceof Error ? catalog.error.message : null) ??
      "The gateway couldn't load the access editor."
    return (
      <>
        <PageHeader
          title={agent.name}
          back={{ to: "/agents", label: "Agents" }}
        />
        <Card padding="none">
          <EmptyState
            icon={Bot}
            tone="danger"
            title="Couldn't load the access"
            description={message}
            action={
              <Button
                variant="outline"
                onClick={() => {
                  void access.refetch()
                  void catalog.refetch()
                }}
              >
                Try Again
              </Button>
            }
          />
        </Card>
      </>
    )
  }

  if (access.isPending || catalog.isPending) {
    return <SkeletonPage />
  }

  return (
    <>
      <PageHeader
        back={{ to: "/agents", label: "Agents" }}
        leading={<IconTile icon={KeyRound} tone={keyTone(0)} size="lg" />}
        title={
          <RenameTitle
            agent={agent}
            onRenamed={() =>
              void queryClient.invalidateQueries({ queryKey: ["agents"] })
            }
          />
        }
        subtitle={
          <>
            <span className="mono">Key {shortKeyId(agent.id)}</span> · Created{" "}
            {formatDate(agent.createdAt)} ·{" "}
            {agent.lastUsedAt
              ? `Used ${relativeTime(agent.lastUsedAt)}`
              : "Never used"}
          </>
        }
        actions={
          <StatusPill tone={revoked ? "off" : "ok"}>
            {revoked ? "Revoked" : "Active"}
          </StatusPill>
        }
      />

      {revoked ? (
        <div
          role="status"
          className="mb-5 flex flex-wrap items-center gap-3 rounded-2xl border border-warn/35 bg-warn-bg px-4 py-3 text-small text-warn-ink"
        >
          <TriangleAlert className="size-4 flex-none" aria-hidden />
          <p className="min-w-0 flex-1">
            <span className="font-semibold">This agent is revoked.</span> Apps
            using this key stop working immediately. Its access is read-only
            until you restore it.
          </p>
          <Button variant="outline" size="sm" onClick={() => void restoreAgent()}>
            <RotateCcw className="size-3.5" aria-hidden />
            Restore
          </Button>
          <DeleteAgentButton agent={agent} />
        </div>
      ) : null}

      <AgentTabs tab={tab} onSelect={selectTab} />

      {tab === "access" ? (
        <div
          role="tabpanel"
          id="agent-panel-access"
          aria-labelledby="agent-tab-access"
          className="grid gap-5 lg:grid-cols-12"
        >
          <div className="lg:col-span-8">
            <Card className="flex max-h-[calc(100vh-20rem)] flex-col">
              {conflict ? (
                <div
                  role="alert"
                  className="mb-4 flex flex-wrap items-center gap-3 rounded-xl border border-warn/35 bg-warn-bg px-3.5 py-2.5 text-small text-warn-ink"
                >
                  <span className="min-w-0 flex-1">{conflict}</span>
                  <Button variant="outline" size="sm" onClick={reloadAccess}>
                    Reload
                  </Button>
                </div>
              ) : null}
              <div className="min-h-0 flex-1 overflow-y-auto pr-1">
                {draft && catalog.data ? (
                  <AccessEditor
                    agentName={agent.name}
                    catalog={catalog.data}
                    value={draft}
                    onChange={(next) => setEdited(next)}
                    disabled={revoked || saving}
                    variant="page"
                  />
                ) : (
                  <SkeletonList rows={4} />
                )}
              </div>
              {revoked ? null : (
                <SaveBar
                  changes={changes}
                  message={consequence}
                  onRevert={() => {
                    setEdited(null)
                    setConflict(null)
                  }}
                  onSave={() => void saveAccess()}
                  saving={saving}
                />
              )}
            </Card>
          </div>
          <div className="grid content-start gap-5 lg:col-span-4">
            <AgentStatsCard
              stats={stats.data}
              loading={stats.isPending}
              catalog={catalog.data}
            />
            <KeyCard
              revoked={revoked}
              onReplace={() => setReplaceOpen(true)}
              onRevoke={() => setRevokeOpen(true)}
            />
          </div>
        </div>
      ) : null}

      {tab === "activity" ? (
        <div
          role="tabpanel"
          id="agent-panel-activity"
          aria-labelledby="agent-tab-activity"
          className="grid gap-5"
        >
          <ActivityTab
            agent={agent}
            stats={stats.data}
            statsLoading={stats.isPending}
            audit={audit.data?.entries}
            auditLoading={audit.isPending}
            auditError={audit.isError ? audit.error.message : null}
            onRetry={() => void audit.refetch()}
            catalog={catalog.data}
          />
        </div>
      ) : null}

      {tab === "key" ? (
        <div
          role="tabpanel"
          id="agent-panel-key"
          aria-labelledby="agent-tab-key"
          className="grid gap-5 lg:grid-cols-12"
        >
          <div className="lg:col-span-8">
            <Card>
              <CardHeader
                title="Connect this agent"
                subtitle="The key stays hidden here. Paste the config into your app."
              />
              <div className="mt-4">
                <ConnectSnippets token={null} />
              </div>
            </Card>
          </div>
          <div className="grid content-start gap-5 lg:col-span-4">
            <KeyCard
              revoked={revoked}
              onReplace={() => setReplaceOpen(true)}
              onRevoke={() => setRevokeOpen(true)}
            />
          </div>
        </div>
      ) : null}

      <ConfirmDialog
        open={replaceOpen}
        onOpenChange={setReplaceOpen}
        title={`Replace the key for “${agent.name}”?`}
        message="The current key stops working immediately. Apps will need the new key."
        confirmLabel="Replace Key"
        destructive={false}
        onConfirm={() => {
          setReplaceOpen(false)
          void rotateKey()
        }}
      />

      <ConfirmDialog
        open={revokeOpen}
        onOpenChange={setRevokeOpen}
        title={`Revoke “${agent.name}”?`}
        message="Apps using this key stop working immediately. You can restore it later from Revoked."
        confirmLabel="Revoke"
        onConfirm={() => {
          setRevokeOpen(false)
          void revokeKey()
        }}
      />

      {rotatedToken ? (
        <NewKeySheet
          agentName={agent.name}
          keyId={agent.id}
          token={rotatedToken}
          onClose={() => setRotatedToken(null)}
        />
      ) : null}

      <ConfirmDialog
        open={guard.pending}
        onOpenChange={(open) => {
          if (!open) guard.stay()
        }}
        title="Leave without saving?"
        message="Your access changes haven't been saved."
        confirmLabel="Leave"
        cancelLabel="Stay"
        destructive={false}
        onConfirm={guard.leave}
      />
    </>
  )

  async function rotateKey() {
    if (!agent) return
    try {
      const response = await api.post<RotateKeyResponse>(
        `/api/keys/${agent.id}/rotate`
      )
      setRotatedToken(response.token)
      await queryClient.invalidateQueries({ queryKey: ["agents"] })
    } catch (caught) {
      toastError(
        "Couldn't replace the key.",
        caught instanceof Error ? caught.message : undefined
      )
    }
  }

  async function revokeKey() {
    if (!agent) return
    try {
      await api.delete(`/api/keys/${agent.id}`)
      setEdited(null)
      await queryClient.invalidateQueries({ queryKey: ["agents"] })
      toastSuccess(
        `“${agent.name}” revoked.`,
        "You can restore it later from Revoked."
      )
    } catch (caught) {
      toastError(
        "Couldn't revoke the key.",
        caught instanceof Error ? caught.message : undefined
      )
    }
  }
}

/* ── Header rename ── */

function RenameTitle({
  agent,
  onRenamed,
}: {
  agent: AgentKey
  onRenamed: () => void
}) {
  const [renaming, setRenaming] = React.useState(false)
  const [name, setName] = React.useState(agent.name)
  const [error, setError] = React.useState<string | null>(null)
  const [saving, setSaving] = React.useState(false)

  function start() {
    setName(agent.name)
    setError(null)
    setRenaming(true)
  }

  function cancel() {
    setName(agent.name)
    setError(null)
    setRenaming(false)
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const next = name.trim()
    if (next.length < 1 || next.length > 60) {
      setError("Use a name of 1 to 60 characters.")
      return
    }
    if (next === agent.name) {
      setRenaming(false)
      return
    }
    setSaving(true)
    setError(null)
    try {
      await api.patch(`/api/keys/${agent.id}`, { name: next })
      onRenamed()
      setRenaming(false)
      toastSuccess("Name saved.")
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "Couldn't rename the agent."
      )
    } finally {
      setSaving(false)
    }
  }

  if (!renaming) {
    return (
      <span className="inline-flex flex-wrap items-center gap-2">
        {agent.name}
        <Button
          variant="ghost"
          size="icon"
          className="size-8"
          aria-label="Rename agent"
          onClick={start}
        >
          <Pencil className="size-4" aria-hidden />
        </Button>
      </span>
    )
  }

  return (
    <form
      onSubmit={(event) => void submit(event)}
      className="flex flex-wrap items-center gap-2"
    >
      <Input
        aria-label="Agent name"
        value={name}
        onChange={(event) => setName(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault()
            cancel()
          }
        }}
        invalid={Boolean(error)}
        size="sm"
        className="w-72 max-w-full text-title font-bold"
        autoFocus
        autoComplete="off"
        spellCheck={false}
      />
      <Button type="submit" variant="primary" size="sm" loading={saving}>
        Save
      </Button>
      <Button variant="ghost" size="sm" onClick={cancel} disabled={saving}>
        Cancel
      </Button>
      {error ? (
        <span
          role="alert"
          className="basis-full text-caption font-medium text-danger-ink"
        >
          {error}
        </span>
      ) : null}
    </form>
  )
}

/* ── Tabs ── */

function AgentTabs({
  tab,
  onSelect,
}: {
  tab: TabKey
  onSelect: (tab: TabKey) => void
}) {
  const refs = React.useRef<Array<HTMLButtonElement | null>>([])

  function onKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    const index = TABS.findIndex((entry) => entry.key === tab)
    let next = index
    if (event.key === "ArrowRight") next = (index + 1) % TABS.length
    else if (event.key === "ArrowLeft")
      next = (index - 1 + TABS.length) % TABS.length
    else if (event.key === "Home") next = 0
    else if (event.key === "End") next = TABS.length - 1
    else return
    event.preventDefault()
    const target = TABS[next]
    if (!target) return
    onSelect(target.key)
    refs.current[next]?.focus()
  }

  return (
    <div
      role="tablist"
      aria-label="Agent sections"
      onKeyDown={onKeyDown}
      className="mb-5 flex gap-1 overflow-x-auto border-b border-line"
    >
      {TABS.map((entry, index) => {
        const selected = entry.key === tab
        return (
          <button
            key={entry.key}
            ref={(node) => {
              refs.current[index] = node
            }}
            type="button"
            role="tab"
            id={`agent-tab-${entry.key}`}
            aria-selected={selected}
            aria-controls={`agent-panel-${entry.key}`}
            tabIndex={selected ? 0 : -1}
            onClick={() => onSelect(entry.key)}
            className={cn(
              "-mb-px border-b-2 px-3.5 py-2.5 text-small font-semibold whitespace-nowrap transition-colors",
              selected
                ? "border-brand text-ink"
                : "border-transparent text-ink-2 hover:text-ink"
            )}
          >
            {entry.label}
          </button>
        )
      })}
    </div>
  )
}

/* ── Right column ── */

function AgentStatsCard({
  stats,
  loading,
  catalog,
}: {
  stats: ActivityStats | undefined
  loading: boolean
  catalog: AccessCatalog | undefined
}) {
  const titleMap = React.useMemo(
    () => (catalog ? toolTitleMap(catalog) : new Map<string, string>()),
    [catalog]
  )

  if (loading) {
    return (
      <Card>
        <div className="h-4 w-24 animate-pulse rounded-full bg-ink/8" />
        <div className="mt-3 h-8 w-28 animate-pulse rounded-full bg-ink/8" />
        <div className="mt-4 h-16 w-full animate-pulse rounded-xl bg-ink/8" />
      </Card>
    )
  }

  const calls = stats?.buckets.map((bucket) => bucket.calls) ?? []
  const top = stats?.byTool.slice(0, 2) ?? []

  return (
    <Card>
      <p className="text-caption text-ink-2">Last 24 hours</p>
      <div className="mt-1 flex items-baseline gap-2">
        <span className="num text-number leading-none font-bold text-ink">
          {formatNumber(stats?.total ?? 0)}
        </span>
        <span className="text-caption text-ink-2">
          calls · {formatNumber(stats?.errors ?? 0)} errors
        </span>
      </div>
      {calls.length > 1 && (stats?.total ?? 0) > 0 ? (
        <Sparkline
          className="mt-3"
          data={calls}
          height={64}
          label={`Calls by this agent over the last 24 hours: ${formatNumber(
            stats?.total ?? 0
          )} calls`}
        />
      ) : (
        <p className="mt-3 text-caption text-ink-2">
          No calls in the last 24 hours.
        </p>
      )}
      <p className="mt-2 text-caption text-ink-2">
        Most used:{" "}
        {top.length === 0 ? (
          "No calls yet"
        ) : (
          top.map((entry, index) => (
            <React.Fragment key={entry.tool}>
              {index > 0 ? ", " : ""}
              <span className="font-semibold text-ink">
                {titleMap.get(entry.tool) ?? entry.tool}
              </span>
            </React.Fragment>
          ))
        )}
      </p>
    </Card>
  )
}

function KeyCard({
  revoked,
  onReplace,
  onRevoke,
}: {
  revoked: boolean
  onReplace: () => void
  onRevoke: () => void
}) {
  return (
    <Card>
      <CardHeader
        title="Key"
        subtitle="If the key leaked, replace it. The old one stops working right away."
      />
      <div className="mt-4 grid gap-2.5">
        <Button variant="outline" onClick={onReplace} disabled={revoked}>
          Replace Key…
        </Button>
        <Button variant="danger" onClick={onRevoke} disabled={revoked}>
          Revoke Key…
        </Button>
      </div>
    </Card>
  )
}

/* ── Activity ── */

function ActivityTab({
  agent,
  stats,
  statsLoading,
  audit,
  auditLoading,
  auditError,
  onRetry,
  catalog,
}: {
  agent: AgentKey
  stats: ActivityStats | undefined
  statsLoading: boolean
  audit: AuditEntry[] | undefined
  auditLoading: boolean
  auditError: string | null
  onRetry: () => void
  catalog: AccessCatalog | undefined
}) {
  const points: ActivityPoint[] = React.useMemo(
    () =>
      (stats?.buckets ?? []).map((bucket) => ({
        date: new Date(bucket.at),
        calls: bucket.calls,
        errors: bucket.errors,
      })),
    [stats]
  )
  const titles = React.useMemo(
    () => (catalog ? toolTitleMap(catalog) : new Map<string, string>()),
    [catalog]
  )

  return (
    <>
      {statsLoading ? (
        <SkeletonChart />
      ) : (
        <Card>
          <CardHeader
            title="Calls"
            subtitle={`${agent.name} · last 24 hours`}
          />
          <div className="mt-4">
            <ActivityAreaChart
              data={points}
              summary={`${countLabel(stats?.total ?? 0, "call")} in the last 24 hours · ${countLabel(
                stats?.errors ?? 0,
                "error"
              )} (dashed)`}
              ariaLabel={`Calls by ${agent.name} over the last 24 hours`}
            />
          </div>
        </Card>
      )}

      <div className="grid gap-5 lg:grid-cols-12">
        <div className="lg:col-span-8">
          <Card>
            <CardHeader
              title="Recent calls"
              subtitle="Newest first · the 50 latest"
            />
            <div className="mt-4">
              {auditLoading ? (
                <SkeletonList rows={4} />
              ) : auditError ? (
                <div className="flex flex-wrap items-center gap-3 rounded-xl border border-danger/35 bg-danger-bg px-3.5 py-2.5 text-small text-danger-ink">
                  <span className="min-w-0 flex-1">{auditError}</span>
                  <Button variant="outline" size="sm" onClick={onRetry}>
                    Try Again
                  </Button>
                </div>
              ) : !audit || audit.length === 0 ? (
                <EmptyState
                  compact
                  icon={ActivityIcon}
                  title="No calls yet"
                  description="Send this agent a task from its app. Calls appear here as they happen."
                />
              ) : (
                <ListGroup label="Recent calls">
                  {audit.map((entry) => {
                    const title = titles.get(entry.tool) ?? entry.tool
                    const itemName = auditItemName(entry.item, catalog)
                    return (
                      <ListRow
                        key={`${entry.at}-${entry.tool}-${entry.durationMs}`}
                        leading={
                          <IconTile
                            icon={entry.effect === "write" ? Wrench : ActivityIcon}
                            tone={entry.ok ? "neutral" : "danger"}
                            size="sm"
                          />
                        }
                        title={title}
                        subtitle={
                          <>
                            {formatDateTime(entry.at)} ·{" "}
                            {entry.via === "cloud" ? "Internet" : "This network"}
                            {itemName ? ` · ${itemName}` : ""}
                          </>
                        }
                        trailing={
                          <>
                            <StatusPill tone={entry.ok ? "ok" : "bad"}>
                              {entry.ok ? "OK" : "Error"}
                            </StatusPill>
                            <span className="num text-caption text-ink-3">
                              {formatDuration(entry.durationMs)}
                            </span>
                          </>
                        }
                      />
                    )
                  })}
                </ListGroup>
              )}
            </div>
          </Card>
        </div>
        <div className="lg:col-span-4">
          <Card>
            <CardHeader title="Most used tools" subtitle="Last 24 hours" />
            <div className="mt-2 divide-y divide-line">
              {(stats?.byTool.slice(0, 6) ?? []).map((entry) => (
                <div key={entry.tool} className="flex items-center gap-3 py-2.5">
                  <span className="min-w-0 flex-1 truncate text-small text-ink">
                    {titles.get(entry.tool) ?? entry.tool}
                  </span>
                  <span className="num text-small text-ink-2">
                    {formatNumber(entry.calls)}
                  </span>
                </div>
              ))}
              {(stats?.byTool.length ?? 0) === 0 ? (
                <p className="py-3 text-small text-ink-2">
                  No calls in the last 24 hours.
                </p>
              ) : null}
            </div>
          </Card>
        </div>
      </div>
    </>
  )
}

function auditItemName(
  item: string | undefined,
  catalog: AccessCatalog | undefined
): string | null {
  if (!item) return null
  const exact = catalog?.items.find((candidate) => candidate.id === item)?.name
  if (exact) return exact
  if (item.startsWith("home:")) return "Home device"
  if (item.startsWith("ssh:")) return "SSH server"
  if (item.startsWith("android:")) return "Android"
  return item
}

/* ── Rotate result ── */

function NewKeySheet({
  agentName,
  keyId,
  token,
  onClose,
}: {
  agentName: string
  keyId: string
  token: string
  onClose: () => void
}) {
  const [copied, setCopied] = React.useState(false)
  const [confirm, setConfirm] = React.useState(false)

  function requestClose() {
    if (!copied) {
      setConfirm(true)
      return
    }
    onClose()
  }

  return (
    <>
      <Sheet
        open
        onOpenChange={(open) => {
          if (!open) requestClose()
        }}
        title="New Key"
        description="Paste this key into your app now. The old key stopped working."
        leading="none"
        doneLabel="Done"
        onDone={requestClose}
        size="md"
      >
        <AgentReadyPanel
          agentName={agentName}
          keyId={keyId}
          token={token}
          onCopied={() => setCopied(true)}
        />
      </Sheet>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title="Close without copying the key?"
        message="You'll need to replace the key again to connect."
        confirmLabel="Close"
        destructive={false}
        onConfirm={onClose}
      />
    </>
  )
}

/* ── Delete permanently (from the revoked banner) ── */

function DeleteAgentButton({ agent }: { agent: AgentKey }) {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [open, setOpen] = React.useState(false)
  const [deleting, setDeleting] = React.useState(false)

  async function remove() {
    setDeleting(true)
    try {
      await api.delete(`/api/keys/${agent.id}/permanent`)
      navigate("/agents")
      queryClient.removeQueries({ queryKey: agentQueryKeys.access(agent.id) })
      void queryClient.invalidateQueries({ queryKey: agentQueryKeys.list })
      void queryClient.invalidateQueries({ queryKey: agentQueryKeys.catalog })
      toastSuccess(`“${agent.name}” deleted permanently.`)
    } catch (caught) {
      toastError(
        "Couldn't delete the agent.",
        caught instanceof Error ? caught.message : undefined
      )
    } finally {
      setDeleting(false)
    }
  }

  return (
    <>
      <Button variant="danger" size="sm" onClick={() => setOpen(true)}>
        Delete Permanently…
      </Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={`Delete “${agent.name}” permanently?`}
        message="This removes the key and its device access. It can't be undone."
        confirmLabel="Delete Permanently"
        loading={deleting}
        onConfirm={() => void remove()}
      />
    </>
  )
}

/* ── Unsaved navigation guard ── */

function useUnsavedGuard(dirty: boolean) {
  const navigate = useNavigate()
  const [pendingTo, setPendingTo] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (!dirty) return
    function onBeforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault()
      event.returnValue = ""
    }
    window.addEventListener("beforeunload", onBeforeUnload)
    return () => window.removeEventListener("beforeunload", onBeforeUnload)
  }, [dirty])

  React.useEffect(() => {
    if (!dirty) return
    function onClick(event: MouseEvent) {
      if (event.defaultPrevented || event.button !== 0) return
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return
      }
      const target = event.target
      if (!(target instanceof Element)) return
      const anchor = target.closest("a[href]")
      if (!(anchor instanceof HTMLAnchorElement)) return
      if (anchor.target && anchor.target !== "_self") return
      if (anchor.hasAttribute("download")) return
      const url = new URL(anchor.href, window.location.href)
      if (url.origin !== window.location.origin) return
      if (
        url.pathname === window.location.pathname &&
        url.search === window.location.search
      ) {
        return
      }
      event.preventDefault()
      event.stopPropagation()
      setPendingTo(`${url.pathname}${url.search}${url.hash}`)
    }
    document.addEventListener("click", onClick, true)
    return () => document.removeEventListener("click", onClick, true)
  }, [dirty])

  return {
    pending: pendingTo !== null,
    stay: () => setPendingTo(null),
    leave: () => {
      const to = pendingTo
      setPendingTo(null)
      if (to) navigate(to)
    },
  }
}
