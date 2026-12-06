import * as React from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { AlertTriangle, FileKey2, RotateCcw, Save, Upload } from "lucide-react"
import {
  Button,
  ConfirmDialog,
  FieldGroup,
  Skeleton,
  StatusPill,
  Textarea,
  toastError,
  toastSuccess,
} from "@/components"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { api } from "@/lib/api"
import { useHomeConfig, useSshConfig } from "./data"
import type { HomeInfo, SshInfo } from "./types"
import { Note, PaneHeading, SectionCard } from "./shared"

function pretty(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

/** Best-effort offset for JSON errors whose message carries no position. */
function guessJsonOffset(text: string): number {
  const stack: string[] = []
  let inString = false
  let escaped = false
  const pairs: Record<string, string> = { "}": "{", "]": "[" }
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      continue
    }
    if (char === "{" || char === "[") {
      stack.push(char)
      continue
    }
    if (char === "}" || char === "]") {
      if (stack.pop() !== pairs[char]) return index
    }
  }
  if (inString || stack.length > 0) return Math.max(0, text.length - 1)
  return -1
}

function lineColumnAt(text: string, offset: number): { line: number; column: number } {
  let line = 1
  let column = 1
  for (let index = 0; index < offset && index < text.length; index += 1) {
    if (text[index] === "\n") {
      line += 1
      column = 1
    } else {
      column += 1
    }
  }
  return { line, column }
}

/** Turn a JSON.parse error into "Line N, column M: reason". */
function formatJsonError(text: string, error: unknown): string {
  const rawMessage = error instanceof Error ? error.message : "Invalid JSON."
  const message = rawMessage.replace(/, "[\s\S]*" is not valid JSON$/, "").trim()
  const lineColumn = /line (\d+) column (\d+)/i.exec(rawMessage)
  if (lineColumn) {
    return `Line ${lineColumn[1]}, column ${lineColumn[2]}: ${message}`
  }
  const position = /position (\d+)/i.exec(rawMessage)
  if (position) {
    const { line, column } = lineColumnAt(text, Number(position[1]))
    return `Line ${line}, column ${column}: ${message}`
  }
  const guessed = guessJsonOffset(text)
  if (guessed >= 0) {
    const { line, column } = lineColumnAt(text, guessed)
    return `Line ${line}, column ${column}: ${message}`
  }
  return message
}

function useJsonText(data: { config: unknown; revision: string } | undefined) {
  const [text, setText] = React.useState("")
  const [baseText, setBaseText] = React.useState("")
  const [revision, setRevision] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (!data || revision !== null) return
    const next = pretty(data.config)
    setText(next)
    setBaseText(next)
    setRevision(data.revision)
  }, [data, revision])

  function reset(next: { config: unknown; revision: string }) {
    const formatted = pretty(next.config)
    setText(formatted)
    setBaseText(formatted)
    setRevision(next.revision)
  }

  return { text, setText, baseText, revision, reset }
}

const NAME_HELP = (keys: Array<{ id: string; name: string }>) =>
  keys.length > 0 ? keys.map((key) => `${key.name}: ${key.id}`).join(", ") : "none"

function JsonEditor({
  id,
  label,
  value,
  onChange,
  error,
  valid,
  helper,
  dirty,
  saving,
  onSave,
  onReload,
  saveLabel,
}: {
  id: string
  label: string
  value: string
  onChange: (value: string) => void
  error: string | null
  valid: boolean
  helper: React.ReactNode
  dirty: boolean
  saving: boolean
  onSave: () => void
  onReload: () => void
  saveLabel: string
}) {
  const messageId = `${id}-message`
  return (
    <div className="space-y-3">
      <label htmlFor={id} className="block text-small font-semibold text-ink-2">
        {label}
      </label>
      <Textarea
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        spellCheck={false}
        invalid={Boolean(error)}
        aria-describedby={messageId}
        rows={18}
        className="mono leading-relaxed"
      />
      <div id={messageId} aria-live="polite">
        {error ? (
          <p className="flex items-start gap-1.5 text-caption font-medium text-danger-ink" role="alert">
            <AlertTriangle className="mt-0.5 size-3.5 flex-none" aria-hidden />
            {error}
          </p>
        ) : valid && dirty ? (
          <p className="text-caption text-ok-ink">Valid JSON. Review the change, then save.</p>
        ) : (
          <p className="text-caption text-ink-3">{helper}</p>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Button variant="ghost" size="sm" onClick={onReload} disabled={saving}>
          <RotateCcw className="size-4" aria-hidden />
          Reload from Server
        </Button>
        <Button variant="primary" onClick={onSave} disabled={!valid || !dirty} loading={saving}>
          <Save className="size-4" aria-hidden />
          {saveLabel}
        </Button>
      </div>
    </div>
  )
}

function HomeEditor() {
  const home = useHomeConfig()
  const queryClient = useQueryClient()
  const editor = useJsonText(home.data)
  const [confirmOpen, setConfirmOpen] = React.useState(false)
  const [saveError, setSaveError] = React.useState<string | null>(null)

  const parsed = React.useMemo(() => {
    if (!editor.text.trim()) return { error: "Enter the home configuration." as const }
    try {
      return { value: JSON.parse(editor.text) as unknown }
    } catch (error) {
      return { error: formatJsonError(editor.text, error) }
    }
  }, [editor.text])
  const valid = !("error" in parsed)
  const dirty = editor.text !== editor.baseText

  const save = useMutation({
    mutationFn: () => {
      if ("error" in parsed) throw new Error(parsed.error)
      return api.put<HomeInfo>("/api/home", { revision: editor.revision, config: parsed.value })
    },
    onSuccess: (data) => {
      setConfirmOpen(false)
      setSaveError(null)
      editor.reset(data)
      queryClient.setQueryData(["settings", "home"], data)
      toastSuccess("Home access saved.", "Every agent's home grants were replaced in one step.")
    },
    onError: (error) => {
      setConfirmOpen(false)
      const message = error instanceof Error ? error.message : "Couldn't save Home access."
      setSaveError(
        message.includes("changed")
          ? `${message} Copy your text, reload, then apply it again.`
          : message
      )
    },
  })

  function reload() {
    setSaveError(null)
    void home.refetch().then((result) => {
      if (result.data) editor.reset(result.data as HomeInfo)
    })
  }

  if (home.isPending) return <Skeleton className="h-96 w-full rounded-2xl" />
  if (home.isError || !home.data) {
    return (
      <Note tone="danger" title="Couldn't load Home access">
        {home.error instanceof Error ? home.error.message : "Try refreshing the page."}
      </Note>
    )
  }

  return (
    <>
      <SectionCard
        title="Home access"
        description="Targets and grants for home devices, files and remotes. This replaces the whole document at once."
      >
        <Note tone="warn" title="For power users">
          The Agents screen is the normal way to change access. This editor lets you change the whole
          home directory and every grant in one save, so it can affect more than one agent.
        </Note>
        {saveError ? (
          <Note tone="danger" title="Couldn't save Home access">
            {saveError}
          </Note>
        ) : null}
        <JsonEditor
          id="home-access-json"
          label="Targets and grants (JSON)"
          value={editor.text}
          onChange={editor.setText}
          error={"error" in parsed ? (parsed.error ?? null) : null}
          valid={valid}
          dirty={dirty}
          saving={save.isPending}
          onSave={() => setConfirmOpen(true)}
          onReload={reload}
          saveLabel="Save Home Access…"
          helper={
            <>
              Active agents — {NAME_HELP(home.data.keys)}. Paired Android IDs —{" "}
              {NAME_HELP(home.data.android)}. Paired desktop IDs — {NAME_HELP(home.data.desktop)}.
            </>
          }
        />
      </SectionCard>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="Save Home access?"
        message="This replaces the whole home configuration and every agent's home grants in one step. Agents can gain or lose devices immediately."
        confirmLabel="Save Home Access"
        destructive={false}
        loading={save.isPending}
        onConfirm={() => save.mutate()}
      />
    </>
  )
}

function SshEditor() {
  const ssh = useSshConfig()
  const queryClient = useQueryClient()
  const editor = useJsonText(ssh.data)
  const [confirmOpen, setConfirmOpen] = React.useState(false)
  const [saveError, setSaveError] = React.useState<string | null>(null)

  const parsed = React.useMemo(() => {
    if (!editor.text.trim()) return { error: "Enter the SSH configuration." as const }
    try {
      return { value: JSON.parse(editor.text) as unknown }
    } catch (error) {
      return { error: formatJsonError(editor.text, error) }
    }
  }, [editor.text])
  const valid = !("error" in parsed)
  const dirty = editor.text !== editor.baseText

  const save = useMutation({
    mutationFn: () => {
      if ("error" in parsed) throw new Error(parsed.error)
      return api.put<SshInfo>("/api/ssh", { revision: editor.revision, config: parsed.value })
    },
    onSuccess: (data) => {
      setConfirmOpen(false)
      setSaveError(null)
      editor.reset(data)
      queryClient.setQueryData(["settings", "ssh"], data)
      toastSuccess("SSH access saved.", "Server, login and grant changes apply to agents immediately.")
    },
    onError: (error) => {
      setConfirmOpen(false)
      const message = error instanceof Error ? error.message : "Couldn't save SSH access."
      setSaveError(
        message.includes("changed")
          ? `${message} Copy your text, reload, then apply it again.`
          : message
      )
    },
  })

  function reload() {
    setSaveError(null)
    void ssh.refetch().then((result) => {
      if (result.data) editor.reset(result.data as SshInfo)
    })
  }

  if (ssh.isPending) return <Skeleton className="h-96 w-full rounded-2xl" />
  if (ssh.isError || !ssh.data) {
    return (
      <Note tone="danger" title="Couldn't load SSH access">
        {ssh.error instanceof Error ? ssh.error.message : "Try refreshing the page."}
      </Note>
    )
  }

  return (
    <>
      <SectionCard
        title="SSH access"
        description="Servers with pinned host keys, login profiles and approved actions. This replaces the whole document at once."
      >
        <Note tone="warn" title="For power users">
          The Agents screen is the normal way to change access. Editing servers, logins and grants
          here can change several agents' access at once.
        </Note>
        {saveError ? (
          <Note tone="danger" title="Couldn't save SSH access">
            {saveError}
          </Note>
        ) : null}
        <JsonEditor
          id="ssh-access-json"
          label="Servers, logins and grants (JSON)"
          value={editor.text}
          onChange={editor.setText}
          error={"error" in parsed ? (parsed.error ?? null) : null}
          valid={valid}
          dirty={dirty}
          saving={save.isPending}
          onSave={() => setConfirmOpen(true)}
          onReload={reload}
          saveLabel="Save SSH Access…"
          helper={
            <>
              Active agents — {NAME_HELP(ssh.data.keys)}. Server fields: <span className="mono">id, host, port, hostKey</span>.
              Login: <span className="mono">id, serverId, username, tier, actions</span>. Grant:{" "}
              <span className="mono">keyId, targetId, read, run, sudo</span>.
            </>
          }
        />
      </SectionCard>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="Save SSH access?"
        message="This replaces the whole SSH configuration and every agent's SSH grants in one step. Agents can gain or lose servers and actions immediately."
        confirmLabel="Save SSH Access"
        destructive={false}
        loading={save.isPending}
        onConfirm={() => save.mutate()}
      />
    </>
  )
}

function SshCredentials() {
  const ssh = useSshConfig()
  const queryClient = useQueryClient()
  const [login, setLogin] = React.useState("")
  const [file, setFile] = React.useState<File | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [confirmReplace, setConfirmReplace] = React.useState(false)
  const [confirmRemove, setConfirmRemove] = React.useState(false)
  const fileInput = React.useRef<HTMLInputElement | null>(null)

  const logins = React.useMemo(() => ssh.data?.config.logins ?? [], [ssh.data])
  const selected = logins.find((entry) => entry.id === login) ?? logins[0]
  const selectedId = selected?.id ?? ""
  const present = Boolean(
    ssh.data?.credentials.find((entry) => entry.targetId === selectedId && entry.present)
  )

  React.useEffect(() => {
    if (!login && logins[0]) setLogin(logins[0].id)
    if (login && !logins.some((entry) => entry.id === login)) setLogin(logins[0]?.id ?? "")
  }, [login, logins])

  const importKey = useMutation({
    mutationFn: async () => {
      if (!file || !selectedId) throw new Error("Choose a login and a private key file first.")
      if (file.size > 8192) throw new Error("The private key file must be at most 8 KiB.")
      const privateKey = await file.text()
      return api.put<SshInfo>(`/api/ssh/logins/${encodeURIComponent(selectedId)}/credential`, {
        revision: ssh.data?.revision,
        privateKey,
      })
    },
    onSuccess: (data) => {
      setConfirmReplace(false)
      setFile(null)
      setError(null)
      if (fileInput.current) fileInput.current.value = ""
      queryClient.setQueryData(["settings", "ssh"], data)
      toastSuccess("SSH key imported.", `The gateway can now use the key for ${selectedId}.`)
    },
    onError: (cause) => {
      setConfirmReplace(false)
      setError(cause instanceof Error ? cause.message : "Couldn't import the key.")
    },
  })

  const removeKey = useMutation({
    mutationFn: () =>
      api.delete<SshInfo>(`/api/ssh/logins/${encodeURIComponent(selectedId)}/credential`, {
        revision: ssh.data?.revision,
      }),
    onSuccess: (data) => {
      setConfirmRemove(false)
      queryClient.setQueryData(["settings", "ssh"], data)
      toastSuccess("SSH key removed.", `New SSH calls to ${selectedId} stop until a key is imported.`)
    },
    onError: (cause) => {
      setConfirmRemove(false)
      toastError("Couldn't remove the SSH key.", cause instanceof Error ? cause.message : undefined)
    },
  })

  return (
    <>
      <SectionCard
        title="SSH credentials"
        description="Import an unencrypted OpenSSH Ed25519 private key for one login profile. Keys are stored outside the gateway config and never shown again."
      >
        {logins.length === 0 ? (
          <p className="text-small text-ink-2">
            Add a login profile in the SSH configuration above first, then import its key here.
          </p>
        ) : (
          <div className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <FieldGroup label="Login profile" hint="The server and username the key belongs to.">
                <Select value={selectedId} onValueChange={setLogin}>
                  <SelectTrigger
                    aria-label="Login profile"
                    className="h-12 w-full rounded-xl border-line-2 bg-surface-inset px-3.5 text-body"
                  >
                    <SelectValue placeholder="Choose a login" />
                  </SelectTrigger>
                  <SelectContent className="rounded-xl border-line-2 bg-popover text-ink">
                    {logins.map((entry) => (
                      <SelectItem key={entry.id} value={entry.id}>
                        {entry.id} — {entry.username} · {entry.tier}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </FieldGroup>
              <FieldGroup label="Credential" hint="Keys are never displayed after import.">
                <div className="flex h-12 items-center gap-2 rounded-xl border border-line bg-surface-inset px-3.5">
                  {present ? (
                    <StatusPill tone="ok">Key imported</StatusPill>
                  ) : (
                    <StatusPill tone="off">No key yet</StatusPill>
                  )}
                  <span className="mono truncate text-caption text-ink-3">{selectedId}</span>
                </div>
              </FieldGroup>
            </div>

            <div>
              <label htmlFor="ssh-credential-file" className="mb-1.5 block text-small font-semibold text-ink-2">
                OpenSSH Ed25519 private key
              </label>
              <input
                ref={fileInput}
                id="ssh-credential-file"
                type="file"
                accept=".key,.pem,.txt,text/plain"
                onChange={(event) => {
                  setFile(event.target.files?.[0] ?? null)
                  setError(null)
                }}
                className="block w-full text-small text-ink-2 file:mr-3 file:rounded-full file:border file:border-line-2 file:bg-surface-2 file:px-3.5 file:py-1.5 file:text-small file:font-semibold file:text-ink"
              />
              <p className="mt-1.5 text-caption text-ink-3">
                Use a local or trusted HTTPS dashboard. The key must be unencrypted and dedicated to this login.
              </p>
            </div>

            {error ? (
              <Note tone="danger" title="Couldn't import the key">
                {error}
              </Note>
            ) : null}

            <div className="flex flex-wrap items-center justify-between gap-3">
              <Button
                variant="danger"
                disabled={!present || removeKey.isPending}
                loading={removeKey.isPending}
                onClick={() => setConfirmRemove(true)}
              >
                Remove Key
              </Button>
              <Button
                variant="primary"
                disabled={!file || !selectedId || importKey.isPending}
                loading={importKey.isPending}
                onClick={() => {
                  if (present) setConfirmReplace(true)
                  else importKey.mutate()
                }}
              >
                <Upload className="size-4" aria-hidden />
                {present ? "Replace Key…" : "Import Key"}
              </Button>
            </div>
          </div>
        )}
      </SectionCard>

      <ConfirmDialog
        open={confirmReplace}
        onOpenChange={setConfirmReplace}
        title={`Replace the SSH key for ${selectedId}?`}
        message="The old key stops working immediately. Agents keep their existing SSH access, but calls fail until the new key is accepted."
        confirmLabel="Replace Key"
        destructive={false}
        loading={importKey.isPending}
        icon={<FileKey2 className="size-6 text-warn-ink" aria-hidden />}
        onConfirm={() => importKey.mutate()}
      />
      <ConfirmDialog
        open={confirmRemove}
        onOpenChange={setConfirmRemove}
        title={`Remove the SSH key for ${selectedId}?`}
        message="New SSH calls to this login stop working. The login profile and grants stay in the configuration."
        confirmLabel="Remove Key"
        destructive
        loading={removeKey.isPending}
        onConfirm={() => removeKey.mutate()}
      />
    </>
  )
}

export function AdvancedPane() {
  return (
    <div className="space-y-5">
      <PaneHeading
        title="Advanced"
        description="Raw configuration for power users. The Agents screen is the normal way to change what an agent can reach."
      />
      <HomeEditor />
      <SshEditor />
      <SshCredentials />
      <p className="text-caption text-ink-3">
        Revision-safe saves: if another tab changed this configuration first, the save is refused and
        asks you to reload instead of overwriting it.
      </p>
    </div>
  )
}
