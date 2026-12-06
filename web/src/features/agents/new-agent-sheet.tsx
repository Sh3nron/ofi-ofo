import * as React from "react"
import { CircleAlert } from "lucide-react"
import { useQueryClient } from "@tanstack/react-query"
import {
  Button,
  Chip,
  ConfirmDialog,
  EmptyState,
  Field,
  Sheet,
  Skeleton,
  SkeletonList,
} from "@/components"
import { api, ApiError } from "@/lib/api"
import { AccessEditor } from "./access-editor"
import { AgentReadyPanel } from "./agent-ready"
import { applyAccessRevision, useAccessCatalog } from "./data"
import { emptyDraft, toAccessBody, type AccessDraft } from "./model"
import type { AccessBody, CreateKeyResponse } from "./types"

const SUGGESTIONS = ["Claude", "ChatGPT", "Cursor", "Home Assistant", "Script"]

export interface NewAgentSheetProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated?: (keyId: string) => void
}

/**
 * One sheet, three steps (name → access → connect), never nested. Safe
 * defaults: Can view and no devices. The token is shown once on step 3; the
 * first real call flips the connection check via the audit event stream.
 */
export function NewAgentSheet({
  open,
  onOpenChange,
  onCreated,
}: NewAgentSheetProps) {
  const queryClient = useQueryClient()
  const catalog = useAccessCatalog(open)
  const [step, setStep] = React.useState(1)
  const [name, setName] = React.useState("")
  const [touched, setTouched] = React.useState(false)
  const [draft, setDraft] = React.useState<AccessDraft>(() => emptyDraft())
  const [created, setCreated] = React.useState<{
    keyId: string
    token: string
  } | null>(null)
  const [creating, setCreating] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [copied, setCopied] = React.useState(false)
  const [confirmClose, setConfirmClose] = React.useState(false)

  const trimmed = name.trim()
  const nameError =
    trimmed.length === 0
      ? touched
        ? "Enter a name for this agent."
        : null
      : trimmed.length > 60
        ? "Use 60 characters or fewer."
        : null
  const nameValid = trimmed.length >= 1 && trimmed.length <= 60

  const wasOpen = React.useRef(false)
  React.useEffect(() => {
    if (open && !wasOpen.current) {
      setStep(1)
      setName("")
      setTouched(false)
      setDraft(emptyDraft())
      setCreated(null)
      setCreating(false)
      setError(null)
      setCopied(false)
      setConfirmClose(false)
    }
    wasOpen.current = open
  }, [open])

  function closeNow() {
    setConfirmClose(false)
    onOpenChange(false)
  }

  function requestClose() {
    if (step === 3 && !copied) {
      setConfirmClose(true)
      return
    }
    closeNow()
  }

  function handleOpenChange(next: boolean) {
    if (!next) {
      requestClose()
      return
    }
    onOpenChange(true)
  }

  function goNext() {
    if (!nameValid) {
      setTouched(true)
      return
    }
    setTouched(true)
    setError(null)
    setStep(2)
  }

  async function create() {
    if (!catalog.data) return
    setCreating(true)
    setError(null)
    try {
      const access: AccessBody = {
        ...toAccessBody(draft, catalog.data),
        homeRevision: catalog.data.revision.home,
        sshRevision: catalog.data.revision.ssh,
      }
      const response = await api.post<CreateKeyResponse>("/api/keys", {
        name: trimmed,
        access,
      })
      setCreated({ keyId: response.key.id, token: response.token })
      setCopied(false)
      setStep(3)
      applyAccessRevision(queryClient, response.access.revision)
      await queryClient.invalidateQueries({ queryKey: ["agents"] })
      void queryClient.invalidateQueries({ queryKey: ["overview"] })
      onCreated?.(response.key.id)
    } catch (caught) {
      const message =
        caught instanceof Error
          ? caught.message
          : "Couldn't create the agent. Try again."
      setError(
        caught instanceof ApiError && caught.status === 409
          ? `${message} Close this sheet and open it again to reload the devices.`
          : message
      )
    } finally {
      setCreating(false)
    }
  }

  const title = step === 1 ? "New Agent" : step === 2 ? "Access" : "Agent Ready"
  const description =
    step === 1
      ? "An agent is an app or script that uses your devices. It gets its own key."
      : step === 2
        ? "Choose what it can reach. Can view with no devices is the safe start."
        : "Connect the app now. This is the only time the key is shown."

  return (
    <>
      <Sheet
        open={open}
        onOpenChange={handleOpenChange}
        title={title}
        description={description}
        steps={3}
        currentStep={step}
        leading={step === 1 ? "cancel" : step === 2 ? "back" : "none"}
        onBack={() => {
          setError(null)
          setStep(1)
        }}
        doneLabel={step === 1 ? "Next" : step === 3 ? "Done" : undefined}
        onDone={step === 1 ? goNext : step === 3 ? requestClose : undefined}
        doneDisabled={step === 1 ? !nameValid : false}
        size="md"
        stickyFooter
        footer={
          step === 1 ? (
            <Button
              variant="primary"
              className="w-full"
              onClick={goNext}
              disabled={!nameValid}
            >
              Next
            </Button>
          ) : step === 2 ? (
            <Button
              variant="primary"
              className="w-full"
              onClick={() => void create()}
              loading={creating}
              disabled={!catalog.data || creating}
            >
              Create Agent
            </Button>
          ) : undefined
        }
      >
        {step === 1 ? (
          <div>
            <Field
              label="Name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              onBlur={() => setTouched(true)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault()
                  goNext()
                }
              }}
              hint="Pick something you'll recognize in Activity."
              error={nameError}
              maxLength={80}
              autoFocus
              autoComplete="off"
              spellCheck={false}
            />
            <div className="mt-4">
              <p className="mb-2 text-small font-semibold text-ink-2">
                Suggestions
              </p>
              <div className="flex flex-wrap gap-2">
                {SUGGESTIONS.map((suggestion) => (
                  <Chip
                    key={suggestion}
                    appearance={name === suggestion ? "selected" : "solid"}
                    onClick={() => {
                      setName(suggestion)
                      setTouched(true)
                    }}
                  >
                    {suggestion}
                  </Chip>
                ))}
              </div>
            </div>
          </div>
        ) : step === 2 ? (
          <div>
            {catalog.isPending ? (
              <div aria-busy className="space-y-3">
                <Skeleton className="h-10 w-full rounded-full" />
                <SkeletonList rows={4} />
              </div>
            ) : catalog.isError ? (
              <EmptyState
                icon={CircleAlert}
                tone="danger"
                compact
                title="Couldn't load the devices"
                description={catalog.error.message}
                action={
                  <Button
                    variant="outline"
                    onClick={() => void catalog.refetch()}
                  >
                    Try Again
                  </Button>
                }
              />
            ) : catalog.data ? (
              <AccessEditor
                agentName={trimmed}
                catalog={catalog.data}
                value={draft}
                onChange={setDraft}
                disabled={creating}
              />
            ) : null}
            {error ? (
              <p
                role="alert"
                className="mt-3 rounded-xl border border-danger/35 bg-danger-bg px-3.5 py-2.5 text-small text-danger-ink"
              >
                {error}
              </p>
            ) : null}
          </div>
        ) : created ? (
          <AgentReadyPanel
            agentName={trimmed}
            keyId={created.keyId}
            token={created.token}
            onCopied={() => setCopied(true)}
          />
        ) : null}
      </Sheet>

      <ConfirmDialog
        open={confirmClose}
        onOpenChange={setConfirmClose}
        title="Close without copying the key?"
        message="You'll need to replace the key to connect."
        confirmLabel="Close"
        destructive={false}
        onConfirm={closeNow}
      />
    </>
  )
}
