import * as React from "react"
import {
  ChevronRight,
  Eye,
  Minus,
  ShieldCheck,
  SlidersHorizontal,
  TriangleAlert,
} from "lucide-react"
import {
  Button,
  Checkbox,
  IconTile,
  SegmentedControl,
  type SegmentedOption,
} from "@/components"
import { cn } from "@/lib/utils"
import { countLabel } from "@/lib/format"
import { itemIcon } from "./icons"
import {
  SSH_MODE_HINT,
  SSH_MODE_LABEL,
  SSH_MODES,
  changeRole,
  groupToolState,
  groupToolsByType,
  itemCheckState,
  itemSubtitle,
  selectAll,
  selectNone,
  setGroupTool,
  setItemTool,
  setSshAction,
  summarySentence,
  toggleItem,
  type AccessDraft,
} from "./model"
import type { AccessCatalog, CatalogItem, Role, ToolView } from "./types"

type RoleValue = Role

const ROLE_OPTIONS: ReadonlyArray<SegmentedOption<RoleValue>> = [
  { value: "viewer", label: "Can view", icon: Eye },
  { value: "operator", label: "Can control" },
]

export interface AccessEditorProps {
  agentName: string
  catalog: AccessCatalog
  value: AccessDraft
  onChange: (next: AccessDraft) => void
  /** Read-only (a revoked agent, or while saving). */
  disabled?: boolean
  variant?: "sheet" | "page"
}

/**
 * The one permission editor. Used by the New Agent sheet (step 2) and the
 * agent detail Access tab. Local state lives in the caller so the detail page
 * can diff it against the saved access.
 */
export function AccessEditor({
  agentName,
  catalog,
  value,
  onChange,
  disabled = false,
  variant = "sheet",
}: AccessEditorProps) {
  const baseId = React.useId()
  const [expanded, setExpanded] = React.useState<ReadonlySet<string>>(new Set())
  const [fineTuneOpen, setFineTuneOpen] = React.useState(false)
  const [roleNote, setRoleNote] = React.useState<string[] | null>(null)

  const summary = summarySentence(value, catalog, agentName)
  const viewer = value.role === "viewer"

  function toggleExpanded(id: string) {
    setExpanded((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function handleRole(nextRole: RoleValue) {
    if (nextRole === value.role) return
    const result = changeRole(value, catalog, nextRole)
    setRoleNote(
      nextRole === "viewer" && result.droppedTitles.length > 0
        ? result.droppedTitles
        : null
    )
    onChange(result.draft)
  }

  return (
    <div className="min-w-0">
      <div
        className={cn(
          variant === "page"
            ? "flex flex-wrap items-center gap-3"
            : "block"
        )}
      >
        {variant === "page" ? (
          <div className="min-w-0">
            <h2 className="text-title leading-tight font-[650] tracking-tight">
              What it can do
            </h2>
            <p className="mt-0.5 text-small text-ink-2">
              Pick the devices this agent can reach.
            </p>
          </div>
        ) : (
          <div className="mb-2 text-small font-semibold text-ink-2">
            What can {agentName} do?
          </div>
        )}
        <div className={cn(variant === "page" && "ml-auto")}>
          <SegmentedControl
            aria-label={`What can ${agentName} do?`}
            block={variant === "sheet"}
            options={ROLE_OPTIONS.map((option) => ({
              ...option,
              disabled,
            }))}
            value={value.role}
            onValueChange={handleRole}
          />
        </div>
      </div>

      <p className="mt-2 text-caption text-ink-2">
        {viewer
          ? "Can view only lets it look. It can't open apps, print or change anything."
          : "Can control also lets it press buttons, print, open apps and run the actions you allow."}
      </p>

      {roleNote ? (
        <div
          role="status"
          className="mt-3 flex items-start gap-2.5 rounded-xl border border-warn/35 bg-warn-bg px-3 py-2.5 text-small text-warn-ink"
        >
          <TriangleAlert className="mt-0.5 size-4 flex-none" aria-hidden />
          <span>
            <span className="font-semibold">
              Can view turned off {countLabel(roleNote.length, "tool")} that can
              change things
            </span>
            {roleNote.length <= 3
              ? `: ${roleNote
                  .map(
                    (title) =>
                      title.charAt(0).toLowerCase() + title.slice(1)
                  )
                  .join(", ")}.`
              : "."}{" "}
            Switch to Can control to allow them again.
          </span>
        </div>
      ) : null}

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <h3 className="text-headline font-[650] text-ink">Devices</h3>
        <div className="ml-auto flex items-center gap-1.5 text-small">
          <Button
            variant="ghost"
            size="sm"
            className="h-8 px-2 font-semibold text-brand-2"
            onClick={() => onChange(selectAll(value, catalog))}
            disabled={disabled}
          >
            All
          </Button>
          <span aria-hidden className="text-ink-3">
            ·
          </span>
          <Button
            variant="ghost"
            size="sm"
            className="h-8 px-2 font-semibold text-brand-2"
            onClick={() => onChange(selectNone(value))}
            disabled={disabled}
          >
            None
          </Button>
        </div>
      </div>

      <div className="mt-2.5 overflow-hidden rounded-2xl border border-line bg-card">
        {catalog.items.map((item) => (
          <DeviceRow
            key={item.id}
            item={item}
            catalog={catalog}
            draft={value}
            expanded={expanded.has(item.id)}
            panelId={`${baseId}-panel-${item.id}`}
            disabled={disabled}
            onChange={onChange}
            onToggleExpanded={() => toggleExpanded(item.id)}
          />
        ))}
      </div>

      <div className="mt-4">
        <button
          type="button"
          aria-expanded={fineTuneOpen}
          aria-controls={`${baseId}-advanced`}
          onClick={() => setFineTuneOpen((open) => !open)}
          className="inline-flex items-center gap-1.5 rounded-full text-small font-semibold text-brand-2 transition-colors hover:text-ink"
        >
          <ChevronRight
            className={cn(
              "size-4 transition-transform",
              fineTuneOpen && "rotate-90"
            )}
            aria-hidden
          />
          <SlidersHorizontal className="size-3.5" aria-hidden />
          Fine-tune individual tools (advanced)
        </button>
        {fineTuneOpen ? (
          <FineTune
            catalog={catalog}
            draft={value}
            disabled={disabled}
            onChange={onChange}
            id={`${baseId}-advanced`}
          />
        ) : null}
      </div>

      <div
        role="status"
        aria-live="polite"
        className="mt-4 rounded-xl border border-brand/30 bg-brand-soft px-3.5 py-3 text-small text-ink"
      >
        <div className="flex items-start gap-2.5">
          <ShieldCheck
            className="mt-0.5 size-4 flex-none text-brand-2"
            aria-hidden
          />
          <p className="min-w-0">{summary}</p>
        </div>
      </div>
    </div>
  )
}

interface DeviceRowProps {
  item: CatalogItem
  catalog: AccessCatalog
  draft: AccessDraft
  expanded: boolean
  panelId: string
  disabled: boolean
  onChange: (next: AccessDraft) => void
  onToggleExpanded: () => void
}

function DeviceRow({
  item,
  catalog,
  draft,
  expanded,
  panelId,
  disabled,
  onChange,
  onToggleExpanded,
}: DeviceRowProps) {
  const state = itemCheckState(draft, item)
  const { icon, tone } = itemIcon(item)
  const usable = item.available && state.total > 0

  return (
    <div className="border-t border-line first:border-t-0">
      <div className="flex items-center gap-3 px-3.5 py-3 sm:px-4">
        <Checkbox
          checked={state.state}
          disabled={disabled || !usable}
          onCheckedChange={(checked) =>
            onChange(toggleItem(draft, catalog, item.id, checked))
          }
          aria-label={`Allow ${item.name}`}
        />
        <IconTile icon={icon} tone={tone} size="sm" />
        <button
          type="button"
          tabIndex={-1}
          onClick={onToggleExpanded}
          aria-expanded={expanded}
          aria-controls={panelId}
          className="min-w-0 flex-1 text-left"
        >
          <span className="block truncate font-[650] text-ink">
            {item.name}
          </span>
          <span className="block truncate text-small text-ink-2">
            {itemSubtitle(item, draft)}
          </span>
        </button>
        <button
          type="button"
          onClick={onToggleExpanded}
          aria-expanded={expanded}
          aria-controls={panelId}
          aria-label={`${expanded ? "Hide" : "Show"} tools for ${item.name}`}
          className="grid size-8 flex-none place-items-center rounded-full text-ink-3 transition-colors hover:bg-ink/6 hover:text-ink"
        >
          <ChevronRight
            className={cn("size-4 transition-transform", expanded && "rotate-90")}
            aria-hidden
          />
        </button>
      </div>
      {expanded ? (
        <ToolsPanel
          item={item}
          catalog={catalog}
          draft={draft}
          id={panelId}
          disabled={disabled}
          onChange={onChange}
        />
      ) : null}
    </div>
  )
}

interface ToolsPanelProps {
  item: CatalogItem
  catalog: AccessCatalog
  draft: AccessDraft
  id: string
  disabled: boolean
  onChange: (next: AccessDraft) => void
}

function ToolsPanel({
  item,
  catalog,
  draft,
  id,
  disabled,
  onChange,
}: ToolsPanelProps) {
  const selection = draft.items[item.id]
  const locked = disabled || !selection
  const viewer = draft.role === "viewer"

  return (
    <div
      id={id}
      className="border-t border-line bg-surface-2 px-3.5 py-3.5 sm:px-4"
    >
      {!selection ? (
        <p className="mb-2 text-caption text-ink-2">
          Tick {item.name} to choose which tools it can use.
        </p>
      ) : null}

      {item.ssh ? (
        <SshActionsPanel
          item={item}
          catalog={catalog}
          draft={draft}
          locked={locked}
          onChange={onChange}
        />
      ) : (
        <div className="space-y-1">
          {item.tools.map((tool) => {
            const checked = selection?.tools.includes(tool.name) ?? false
            const blockedByRole = viewer && tool.effect === "write"
            return (
              <ToolCheck
                key={tool.name}
                tool={tool}
                checked={checked}
                disabled={locked || blockedByRole}
                blockedByRole={blockedByRole}
                ariaLabel={`${tool.title} for ${item.name}`}
                onToggle={(next) =>
                  onChange(setItemTool(draft, catalog, item.id, tool.name, next))
                }
              />
            )
          })}
        </div>
      )}

      {item.ssh && viewer ? (
        <p className="mt-2 text-caption text-warn-ink">
          Can view can only read. Switch to Can control to allow run and
          administrator actions.
        </p>
      ) : null}
    </div>
  )
}

function SshActionsPanel({
  item,
  catalog,
  draft,
  locked,
  onChange,
}: {
  item: CatalogItem
  catalog: AccessCatalog
  draft: AccessDraft
  locked: boolean
  onChange: (next: AccessDraft) => void
}) {
  const selection = draft.items[item.id]
  const viewer = draft.role === "viewer"
  return (
    <div className="space-y-3.5">
      {SSH_MODES.map((mode) => {
        const actions = item.ssh?.actions[mode] ?? []
        if (actions.length === 0) return null
        const blockedByRole = viewer && mode !== "read"
        return (
          <fieldset key={mode} className="min-w-0">
            <legend className="text-small font-semibold text-ink">
              {SSH_MODE_LABEL[mode]}
            </legend>
            <p className="text-caption text-ink-2">{SSH_MODE_HINT[mode]}</p>
            <div className="mt-1 space-y-0.5">
              {actions.map((action) => {
                const checked = selection?.ssh?.[mode].includes(action.id) ?? false
                return (
                  <div
                    key={action.id}
                    className="flex cursor-pointer items-center gap-2.5 rounded-lg px-1 py-1 hover:bg-ink/4"
                    onClick={(event) => {
                      if ((event.target as HTMLElement).closest("button")) return
                      if (locked || blockedByRole) return
                      onChange(
                        setSshAction(
                          draft,
                          catalog,
                          item.id,
                          mode,
                          action.id,
                          !checked
                        )
                      )
                    }}
                  >
                    <Checkbox
                      checked={checked}
                      disabled={locked || blockedByRole}
                      onCheckedChange={(next) =>
                        onChange(
                          setSshAction(
                            draft,
                            catalog,
                            item.id,
                            mode,
                            action.id,
                            next
                          )
                        )
                      }
                      aria-label={`${action.id} (${SSH_MODE_LABEL[mode]}) for ${item.name}`}
                    />
                    <span className="mono min-w-0 truncate text-ink-2">
                      {action.id}
                    </span>
                  </div>
                )
              })}
            </div>
            {blockedByRole ? (
              <p className="mt-1 text-caption text-warn-ink">
                Can view can't run these.
              </p>
            ) : null}
          </fieldset>
        )
      })}
    </div>
  )
}

function ToolCheck({
  tool,
  checked,
  disabled,
  blockedByRole,
  ariaLabel,
  onToggle,
}: {
  tool: ToolView
  checked: boolean
  disabled: boolean
  blockedByRole: boolean
  ariaLabel: string
  onToggle: (checked: boolean) => void
}) {
  return (
    <div
      className="flex cursor-pointer items-start gap-3 rounded-lg px-1 py-1.5 hover:bg-ink/4"
      onClick={(event) => {
        if ((event.target as HTMLElement).closest("button")) return
        if (disabled) return
        onToggle(!checked)
      }}
    >
      <div className="pt-0.5">
        <Checkbox
          checked={checked}
          disabled={disabled}
          onCheckedChange={onToggle}
          aria-label={ariaLabel}
        />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-[550] text-ink">{tool.title}</span>
          {tool.effect === "write" ? (
            <span className="rounded-full bg-warn-bg px-2 py-0.5 text-caption font-semibold text-warn-ink">
              Changes things
            </span>
          ) : null}
        </div>
        <p className="text-caption text-ink-2">{tool.description}</p>
        {blockedByRole ? (
          <p className="text-caption text-warn-ink">
            Can view can't use this. Choose Can control to allow it.
          </p>
        ) : null}
      </div>
    </div>
  )
}

function FineTune({
  catalog,
  draft,
  disabled,
  onChange,
  id,
}: {
  catalog: AccessCatalog
  draft: AccessDraft
  disabled: boolean
  onChange: (next: AccessDraft) => void
  id: string
}) {
  const groups = groupToolsByType(catalog)
  const viewer = draft.role === "viewer"

  return (
    <div
      id={id}
      className="mt-3 space-y-4 rounded-2xl border border-line bg-surface-2 p-4"
    >
      {groups.map((group) => {
        const selectedOfType = catalog.items.filter(
          (item) => item.type === group.type && draft.items[item.id]
        ).length
        return (
          <section key={group.type} className="min-w-0">
            <h4 className="text-small font-semibold text-ink">{group.type}</h4>
            <p className="text-caption text-ink-2">
              {selectedOfType === 0
                ? `Tick a ${group.type} device above to use these.`
                : `${countLabel(selectedOfType, "device")} selected above.`}
            </p>
            <div className="mt-1 space-y-1">
              {group.tools.map(({ tool, itemIds }) => {
                const state = groupToolState(draft, tool, itemIds)
                const blockedByRole = viewer && tool.effect === "write"
                const isDisabled =
                  disabled || blockedByRole || state.selectedItems === 0
                return (
                  <div
                    key={tool.name}
                    className="flex items-start gap-3 rounded-lg px-1 py-1 hover:bg-ink/4"
                    onClick={(event) => {
                      if ((event.target as HTMLElement).closest("button")) return
                      if (isDisabled) return
                      onChange(
                        setGroupTool(
                          draft,
                          catalog,
                          tool,
                          itemIds,
                          state.state !== true
                        )
                      )
                    }}
                  >
                    <div className="pt-0.5">
                      <Checkbox
                        checked={state.state}
                        disabled={isDisabled}
                        onCheckedChange={(checked) =>
                          onChange(
                            setGroupTool(draft, catalog, tool, itemIds, checked)
                          )
                        }
                        aria-label={`${tool.title} for ${group.type}`}
                      />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-[550] text-ink">{tool.title}</span>
                        {tool.effect === "write" ? (
                          <span className="rounded-full bg-warn-bg px-2 py-0.5 text-caption font-semibold text-warn-ink">
                            Changes things
                          </span>
                        ) : null}
                      </div>
                      <p className="text-caption text-ink-2">{tool.description}</p>
                      {blockedByRole ? (
                        <p className="text-caption text-warn-ink">
                          Can view can't use this. Choose Can control to allow it.
                        </p>
                      ) : null}
                    </div>
                  </div>
                )
              })}
            </div>
          </section>
        )
      })}
      <p className="flex items-start gap-2 text-caption text-ink-2">
        <Minus className="mt-0.5 size-3.5 flex-none" aria-hidden />
        This list changes the device rows above. It never adds a device.
      </p>
    </div>
  )
}
