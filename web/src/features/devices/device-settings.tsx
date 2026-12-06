import * as React from "react"
import { useQueryClient } from "@tanstack/react-query"
import {
  CopyField,
  Card,
  CardHeader,
  Button,
  Checkbox,
  ConfirmDialog,
  Field,
  FieldGroup,
  IconTile,
  Input,
  StatusPill,
  Textarea,
  toastError,
  toastSuccess,
} from "@/components"
import { SkeletonText } from "@/components/skeletons"
import { api } from "@/lib/api"
import { formatTime, relativeTime } from "@/lib/format"
import { KeyRound } from "lucide-react"
import { deviceKeys, useDevicePackages } from "./api"
import { isHttpUrl, messageOf } from "./form-utils"
import type {
  AdbDevice,
  DesktopDevice,
  DeviceSummaryRow,
  DevicesConfigResponse,
  HomeResponse,
  PublicAgentKey,
  SshLogin,
  SshResponse,
} from "./types"

/* ── Android allowlist ─────────────────────────────────────────────── */

export function AndroidAllowlistCard({
  row,
  device,
}: {
  row: DeviceSummaryRow
  device: AdbDevice | undefined
}) {
  const queryClient = useQueryClient()
  const packages = useDevicePackages(device?.id ?? "", Boolean(device?.serial))
  const [search, setSearch] = React.useState("")
  const [selected, setSelected] = React.useState<Set<string>>(
    () => new Set(device?.allowPackages ?? [])
  )
  const [fallbackText, setFallbackText] = React.useState(
    (device?.allowPackages ?? []).join("\n")
  )
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const savedKey = (device?.allowPackages ?? []).join("\n")

  React.useEffect(() => {
    setSelected(new Set((device?.allowPackages ?? [])))
    setFallbackText((device?.allowPackages ?? []).join("\n"))
    // Re-sync only when the saved list itself changes.
  }, [savedKey])

  if (!device) {
    return (
      <Card>
        <CardHeader title="Allowed apps" subtitle="Loading device settings…" />
        <div className="mt-5">
          <SkeletonText lines={4} />
        </div>
      </Card>
    )
  }

  const fallback = !device.serial || packages.isError
  const installed = (packages.data?.packages ?? []).map((entry) => entry.package)
  const all = [...new Set([...installed, ...(device?.allowPackages ?? [])])].sort()
  const needle = search.trim().toLowerCase()
  const visible = needle
    ? all.filter((name) => name.toLowerCase().includes(needle))
    : all
  const currentList = fallback
    ? [...new Set(fallbackText.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean))]
    : [...selected]
  const dirty = [...currentList].sort().join("\n") !== [...(device?.allowPackages ?? [])].sort().join("\n")

  function toggle(packageName: string) {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(packageName)) next.delete(packageName)
      else next.add(packageName)
      return next
    })
  }

  async function save() {
    if (!device) return
    setBusy(true)
    setError(null)
    try {
      await api.post(`/api/devices/adb/${encodeURIComponent(device.id)}/allow`, {
        packages: currentList,
      })
      await queryClient.invalidateQueries({ queryKey: ["devices"] })
      toastSuccess(
        "Allowed apps saved.",
        currentList.length === 0
          ? "No apps can be opened remotely on this device."
          : `${currentList.length} ${currentList.length === 1 ? "app" : "apps"} can be opened remotely.`
      )
    } catch (caught) {
      const message = messageOf(caught)
      setError(message)
      toastError("Couldn’t save the allowed apps.", message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card>
      <CardHeader
        title="Allowed apps"
        subtitle="Only these installed apps can be opened remotely."
        actions={
          <StatusPill tone="off" dot={false}>
            {currentList.length} allowed
          </StatusPill>
        }
      />

      {packages.isLoading ? (
        <div className="mt-5">
          <SkeletonText lines={5} />
        </div>
      ) : fallback ? (
        <div className="mt-5">
          <FieldGroup
            label="Packages"
            hint={
              packages.isError
                ? `${messageOf(packages.error)} Enter package names one per line instead.`
                : "Connect this device first to list its apps. For now, enter package names one per line."
            }
            error={error ?? undefined}
          >
            <Textarea
              rows={6}
              spellCheck={false}
              value={fallbackText}
              onChange={(event) => setFallbackText(event.target.value)}
              aria-label="Allowed packages"
            />
          </FieldGroup>
        </div>
      ) : (
        <div className="mt-4">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              size="sm"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search installed apps"
              aria-label="Search installed apps"
              className="max-w-72"
            />
            <span className="text-caption text-ink-2">
              {visible.length} of {all.length}
              {packages.data?.truncated ? " (first 500 listed)" : ""}
            </span>
          </div>
          <div className="mt-3 max-h-72 overflow-y-auto rounded-xl border border-line bg-surface-inset p-1">
            {visible.length === 0 ? (
              <p className="px-3 py-4 text-caption text-ink-2">
                No installed app matches “{search}”.
              </p>
            ) : (
              visible.map((packageName) => {
                const id = `pkg-${packageName.replace(/[^a-zA-Z0-9_-]/g, "-")}`
                return (
                  <label
                    key={packageName}
                    htmlFor={id}
                    className="flex cursor-pointer items-center gap-3 rounded-lg px-3 py-2 hover:bg-ink/5"
                  >
                    <Checkbox
                      id={id}
                      checked={selected.has(packageName)}
                      onCheckedChange={() => toggle(packageName)}
                      aria-label={`Allow ${packageName}`}
                    />
                    <span className="mono min-w-0 flex-1 truncate text-ink">
                      {packageName}
                    </span>
                  </label>
                )
              })
            )}
          </div>
          {error ? (
            <p role="alert" className="mt-2 text-caption text-danger-ink">
              {error}
            </p>
          ) : null}
        </div>
      )}

      <div className="mt-4 flex items-center gap-2">
        <Button
          size="sm"
          variant="primary"
          onClick={() => void save()}
          loading={busy}
          disabled={!device || !dirty}
        >
          Save Changes
        </Button>
        <span className="text-caption text-ink-3">
          {row.name}
          {device?.serial ? "" : " · not connected"}
        </span>
      </div>
    </Card>
  )
}

/* ── Home Assistant ────────────────────────────────────────────────── */

export function HomeAssistantSettingsCard({
  devices,
}: {
  devices: DevicesConfigResponse | undefined
}) {
  const queryClient = useQueryClient()
  const savedUrl = devices?.homeAssistant.url ?? ""
  const [url, setUrl] = React.useState(savedUrl)
  const [token, setToken] = React.useState("")
  const [errors, setErrors] = React.useState<Record<string, string>>({})
  const [busy, setBusy] = React.useState(false)

  React.useEffect(() => {
    setUrl(savedUrl)
  }, [savedUrl])

  async function save(event: React.FormEvent) {
    event.preventDefault()
    const next: Record<string, string> = {}
    if (!isHttpUrl(url.trim())) {
      next.url = "Use the address you open Home Assistant at, including the port."
    }
    setErrors(next)
    if (Object.keys(next).length > 0) return
    setBusy(true)
    try {
      await api.put("/api/devices/homeassistant", {
        url: url.trim(),
        ...(token.trim() ? { token: token.trim() } : {}),
      })
      await queryClient.invalidateQueries({ queryKey: ["devices"] })
      setToken("")
      toastSuccess("Home Assistant saved.")
    } catch (caught) {
      toastError("Couldn’t save Home Assistant.", messageOf(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card>
      <CardHeader
        title="Home Assistant"
        subtitle="The address and token the gateway uses to reach it."
        actions={
          devices?.homeAssistant.configured ? (
            <StatusPill tone="ok">Configured</StatusPill>
          ) : (
            <StatusPill tone="warn">Not configured</StatusPill>
          )
        }
      />
      <form onSubmit={save} className="mt-4 grid gap-4" noValidate>
        <Field
          label="Address"
          value={url}
          onChange={(event) => setUrl(event.target.value)}
          placeholder="http://homeassistant.local:8123"
          error={errors.url}
        />
        <Field
          label="New long-lived token"
          type="password"
          optional
          value={token}
          onChange={(event) => setToken(event.target.value)}
          placeholder="Leave blank to keep the current token"
          autoComplete="off"
          hint="Create one in Home Assistant under your profile › Security › Long-lived access tokens."
        />
        <div>
          <Button type="submit" size="sm" variant="primary" loading={busy}>
            Save Changes
          </Button>
        </div>
      </form>
    </Card>
  )
}

/* ── SSH logins ────────────────────────────────────────────────────── */

const TIER_LABEL: Record<SshLogin["tier"], string> = {
  read: "Can read",
  run: "Can run",
  sudo: "Can use sudo",
}

export function SshSettingsCard({ ssh, row }: { ssh: SshResponse; row: DeviceSummaryRow }) {
  const logins = ssh.config.logins.filter((login) => login.serverId === row.detailId)
  return (
    <Card>
      <CardHeader
        title="Logins and keys"
        subtitle="Each login can use one private key. Agents only reach the commands you allow."
      />
      {logins.length === 0 ? (
        <p className="mt-4 text-sm text-ink-2">
          No logins are configured for this computer yet.
        </p>
      ) : (
        <div className="mt-4 grid gap-3">
          {logins.map((login) => (
            <SshLoginRow
              key={login.id}
              login={login}
              ssh={ssh}
              present={ssh.credentials.some(
                (credential) =>
                  credential.targetId === login.id && credential.present
              )}
            />
          ))}
        </div>
      )}
    </Card>
  )
}

function SshLoginRow({
  login,
  ssh,
  present,
}: {
  login: SshLogin
  ssh: SshResponse
  present: boolean
}) {
  const queryClient = useQueryClient()
  const fileRef = React.useRef<HTMLInputElement>(null)
  const [busy, setBusy] = React.useState<"import" | "remove" | null>(null)
  const [confirmOpen, setConfirmOpen] = React.useState(false)

  async function importKey(file: File) {
    setBusy("import")
    try {
      const privateKey = await file.text()
      const updated = await api.put<SshResponse>(
        `/api/ssh/logins/${encodeURIComponent(login.id)}/credential`,
        { revision: ssh.revision, privateKey }
      )
      queryClient.setQueryData(deviceKeys.ssh, updated)
      await queryClient.invalidateQueries({ queryKey: ["devices"] })
      toastSuccess("Key imported.", `${login.username} can use this login again.`)
    } catch (error) {
      toastError("Couldn’t import the key.", messageOf(error))
    } finally {
      setBusy(null)
      if (fileRef.current) fileRef.current.value = ""
    }
  }

  async function removeKey() {
    setBusy("remove")
    try {
      const updated = await api.delete<SshResponse>(
        `/api/ssh/logins/${encodeURIComponent(login.id)}/credential`,
        { revision: ssh.revision }
      )
      queryClient.setQueryData(deviceKeys.ssh, updated)
      await queryClient.invalidateQueries({ queryKey: ["devices"] })
      toastSuccess("Key removed.", `${login.username} can no longer sign in.`)
      setConfirmOpen(false)
    } catch (error) {
      toastError("Couldn’t remove the key.", messageOf(error))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="rounded-2xl border border-line bg-surface-2/40 p-3.5">
      <div className="flex flex-wrap items-center gap-3">
        <IconTile icon={KeyRound} tone={present ? "ok" : "amber"} size="sm" />
        <div className="min-w-0 flex-1">
          <p className="mono truncate text-ink">{login.username}</p>
          <p className="text-caption text-ink-2">
            {TIER_LABEL[login.tier]} ·{" "}
            {login.actions.length === 1
              ? "1 allowed command"
              : `${login.actions.length} allowed commands`}
          </p>
        </div>
        <StatusPill tone={present ? "ok" : "warn"}>
          {present ? "Key added" : "Key needed"}
        </StatusPill>
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        <input
          ref={fileRef}
          type="file"
          className="sr-only"
          aria-label={`Private key for ${login.username}`}
          onChange={(event) => {
            const file = event.target.files?.[0]
            if (file) void importKey(file)
          }}
        />
        <Button
          size="sm"
          variant="outline"
          onClick={() => fileRef.current?.click()}
          loading={busy === "import"}
          disabled={busy !== null}
        >
          {present ? "Replace Key…" : "Import Key…"}
        </Button>
        {present ? (
          <Button
            size="sm"
            variant="danger"
            onClick={() => setConfirmOpen(true)}
            disabled={busy !== null}
          >
            Remove Key…
          </Button>
        ) : null}
      </div>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={`Remove the key for ${login.username}?`}
        message="Agents using this login lose SSH access until you import a key again."
        confirmLabel="Remove Key"
        onConfirm={() => void removeKey()}
        loading={busy === "remove"}
      />
    </div>
  )
}

/* ── Remote desktop ────────────────────────────────────────────────── */

export function DesktopSettingsCard({
  row,
  devices,
  keys,
  pairCode,
  pairExpiresAt,
  onRevoked,
}: {
  row: DeviceSummaryRow
  devices: DesktopDevice[] | undefined
  keys: PublicAgentKey[] | undefined
  pairCode?: string
  pairExpiresAt?: number
  onRevoked: () => void
}) {
  const queryClient = useQueryClient()
  const [busy, setBusy] = React.useState<"release" | "revoke" | null>(null)
  const [confirmOpen, setConfirmOpen] = React.useState(false)
  const [now] = React.useState(() => Date.now())
  if (!devices) {
    return (
      <Card>
        <CardHeader title="Pairing and sharing" subtitle="Loading device settings…" />
        <div className="mt-4">
          <SkeletonText lines={4} />
        </div>
      </Card>
    )
  }
  const device = devices.find((entry) => entry.id === row.detailId)
  if (!device) {
    return (
      <Card>
        <CardHeader title="Pairing and sharing" />
        <p className="mt-4 text-sm text-ink-2">
          This workstation is no longer paired with the gateway.
        </p>
      </Card>
    )
  }
  const shareAgent = device.share
    ? keys?.find((key) => key.id === device.share?.keyId)?.name
    : undefined
  const expired =
    pairExpiresAt !== undefined && now > pairExpiresAt

  async function endShare() {
    setBusy("release")
    try {
      await api.post(
        `/api/desktop/devices/${encodeURIComponent(row.detailId)}/release`,
        {}
      )
      await queryClient.invalidateQueries({ queryKey: ["devices"] })
      toastSuccess("Share ended.", "The agent loses access immediately.")
    } catch (error) {
      toastError("Couldn’t end the share.", messageOf(error))
    } finally {
      setBusy(null)
    }
  }

  async function revoke() {
    setBusy("revoke")
    try {
      await api.delete(
        `/api/desktop/devices/${encodeURIComponent(row.detailId)}`
      )
      await queryClient.invalidateQueries({ queryKey: ["devices"] })
      toastSuccess(device?.paired ? "Pairing revoked." : "Pairing cancelled.")
      setConfirmOpen(false)
      onRevoked()
    } catch (error) {
      toastError("Couldn’t remove the pairing.", messageOf(error))
    } finally {
      setBusy(null)
    }
  }

  return (
    <Card>
      <CardHeader
        title="Pairing and sharing"
        subtitle="The companion app on the workstation controls the share."
        actions={
          device?.share ? (
            <StatusPill tone="ok">Sharing now</StatusPill>
          ) : device?.paired ? (
            <StatusPill tone="off">Ready</StatusPill>
          ) : (
            <StatusPill tone="warn">Waiting for pairing</StatusPill>
          )
        }
      />

      {pairCode ? (
        <div className="mt-4 rounded-2xl border border-accent-line bg-brand-soft p-4">
          <p className="text-small font-semibold text-ink">
            Enter this code in the companion app
          </p>
          <div className="mt-2.5">
            <CopyField
              value={pairCode}
              label="One-time pairing code"
              copyLabel="Copy Code"
            />
          </div>
          <p className="mt-2 text-caption text-ink-2">
            {expired
              ? "This code has expired. Remove the device and pair it again."
              : `Expires ${pairExpiresAt ? `at ${formatTime(pairExpiresAt)} (${relativeTime(pairExpiresAt)})` : "in 10 minutes"}.`}{" "}
            In the app, choose Add workstation and paste the code.
          </p>
        </div>
      ) : device?.paired ? (
        <p className="mt-4 text-sm text-ink-2">
          This workstation is paired. Start a share from the companion app to
          let an agent use it.
        </p>
      ) : (
        <p className="mt-4 text-sm text-ink-2">
          Waiting for the companion app to finish pairing. Keep the app open
          and enter the code shown when you added it.
        </p>
      )}

      {device?.share ? (
        <div className="mt-4 rounded-xl border border-line bg-surface-inset px-3.5 py-3">
          <p className="text-small font-semibold text-ink">
            {device.share.mode === "control" ? "Can control" : "View only"}
          </p>
          <p className="text-caption text-ink-2">
            Shared with {shareAgent ?? device.share.keyId}
          </p>
        </div>
      ) : null}

      <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
        {device?.share ? (
          <Button
            size="sm"
            variant="outline"
            onClick={() => void endShare()}
            loading={busy === "release"}
            disabled={busy !== null}
          >
            End Share
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="danger"
          onClick={() => setConfirmOpen(true)}
          disabled={busy !== null}
        >
          {device?.paired ? "Revoke Pairing…" : "Cancel Pairing…"}
        </Button>
      </div>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={
          device?.paired
            ? `Revoke the pairing for “${row.name}”?`
            : `Cancel the pairing for “${row.name}”?`
        }
        message={
          device?.paired
            ? "The workstation must pair again with a new code."
            : "The pairing code stops working and the workstation must start again."
        }
        confirmLabel={device?.paired ? "Revoke Pairing" : "Cancel Pairing"}
        onConfirm={() => void revoke()}
        loading={busy === "revoke"}
      />
    </Card>
  )
}

/* ── Home target ───────────────────────────────────────────────────── */

export function HomeTargetSettingsCard({
  row,
  home,
}: {
  row: DeviceSummaryRow
  home: HomeResponse | undefined
}) {
  if (!home) {
    return (
      <Card>
        <CardHeader title="Device settings" subtitle="Loading device settings…" />
        <div className="mt-4">
          <SkeletonText lines={4} />
        </div>
      </Card>
    )
  }
  const target = home.config.targets.find((entry) => entry.id === row.detailId)
  if (!target) {
    return (
      <Card>
        <CardHeader title="Device settings" />
        <p className="mt-4 text-sm text-ink-2">
          This target is no longer in the home configuration.
        </p>
      </Card>
    )
  }

  const fields: Array<{ label: string; value: React.ReactNode }> = []
  switch (target.kind) {
    case "entity":
      fields.push({ label: "Entity", value: <span className="mono">{target.entityId}</span> })
      fields.push({ label: "Event history", value: target.events ? "On" : "Off" })
      break
    case "scene":
    case "camera":
      fields.push({ label: "Entity", value: <span className="mono">{target.entityId}</span> })
      break
    case "android":
    case "remote_desktop":
      fields.push({ label: "Device", value: <span className="mono">{target.deviceId}</span> })
      break
    case "media": {
      for (const role of ["playback", "display", "audio"] as const) {
        const value = target[role]
        if (value) fields.push({ label: role, value: <span className="mono">{value}</span> })
      }
      fields.push({ label: "Actions", value: target.actions.join(", ") })
      if (target.sources?.length) {
        fields.push({ label: "Sources", value: target.sources.join(", ") })
      }
      break
    }
    case "speaker":
      fields.push({ label: "Players", value: <span className="mono">{target.players.join(", ")}</span> })
      fields.push({ label: "Voice", value: <span className="mono">{target.ttsEntity}</span> })
      break
    case "printer":
      fields.push({ label: "Address", value: <span className="mono break-all">{target.url}</span> })
      break
    case "nas":
    case "repo":
      fields.push({ label: "Folder", value: <span className="mono break-all">{target.root}</span> })
      break
    case "workspace":
      fields.push({
        label: "Folder",
        value: target.root ? (
          <span className="mono break-all">{target.root}</span>
        ) : (
          "Uploaded files only"
        ),
      })
      if (target.photoDeviceId) {
        fields.push({ label: "Photos from", value: <span className="mono">{target.photoDeviceId}</span> })
      }
      break
    case "browser":
      fields.push({ label: "Companion", value: <span className="mono break-all">{target.endpoint}</span> })
      fields.push({ label: "Token variable", value: <span className="mono">{target.tokenEnv}</span> })
      fields.push({ label: "Allowed origins", value: target.origins.join(", ") })
      break
    case "photos":
      fields.push({ label: "Immich", value: <span className="mono break-all">{target.url}</span> })
      fields.push({ label: "Token variable", value: <span className="mono">{target.tokenEnv}</span> })
      fields.push({ label: "Album", value: <span className="mono">{target.albumId}</span> })
      break
    case "desktop":
      fields.push({ label: "Window", value: <span className="mono">{target.windowId}</span> })
      break
  }

  return (
    <Card>
      <CardHeader
        title="Device settings"
        subtitle="This target is configured in the home configuration."
      />
      <dl className="mt-4 grid gap-3">
        {fields.map((field) => (
          <div key={field.label} className="flex flex-wrap items-baseline gap-2">
            <dt className="min-w-24 text-caption text-ink-2 capitalize">{field.label}</dt>
            <dd className="min-w-0 flex-1 text-small text-ink">{field.value}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-4 text-caption text-ink-3">
        Edit these values in Settings › Advanced.
      </p>
    </Card>
  )
}
