import * as React from "react"
import { useNavigate } from "react-router"
import { useQueryClient } from "@tanstack/react-query"
import {
  House,
  Monitor,
  Server,
  Smartphone,
  Wifi,
} from "lucide-react"
import {
  Button,
  Field,
  FieldGroup,
  IconTile,
  ListGroup,
  ListRow,
  SegmentedControl,
  Sheet,
  StatusPill,
  toastSuccess,
} from "@/components"
import { SkeletonList } from "@/components/skeletons"
import { api } from "@/lib/api"
import { useAdbScan, useHomeConfig, useSshConfig } from "./api"
import { MORE_KINDS, deviceVisual, homeKindTitle } from "./device-visuals"
import { HomeTargetForm } from "./home-target-form"
import {
  extractEd25519HostKey,
  friendlyScanError,
  isAbsolutePath,
  isHttpUrl,
  messageOf,
  parseHostPort,
  slugify,
  uniqueId,
} from "./form-utils"
import type {
  AdbDevice,
  AdbScanDevice,
  AddKind,
  DesktopPairResponse,
  HomeTargetKind,
  SshAction,
  SshConfig,
  SshResponse,
} from "./types"

export interface AddDeviceSheetProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

type FinishOptions = {
  description?: string
  state?: Record<string, unknown>
}

const HOME_KIND_SET = new Set<HomeTargetKind>([
  "entity",
  "scene",
  "camera",
  "android",
  "media",
  "speaker",
  "printer",
  "nas",
  "workspace",
  "repo",
  "browser",
  "desktop",
  "remote_desktop",
  "photos",
])

function isHomeKind(kind: AddKind | null): kind is HomeTargetKind {
  return kind !== null && HOME_KIND_SET.has(kind as HomeTargetKind)
}

const PRIMARY_CHOICES: Array<{
  kind: AddKind
  title: string
  description: string
  icon: typeof Smartphone
  tone: "violet" | "cyan" | "neutral" | "amber"
}> = [
  {
    kind: "android",
    title: "Android phone or TV",
    description: "Open apps and read the screen over wireless debugging.",
    icon: Smartphone,
    tone: "violet",
  },
  {
    kind: "homeassistant",
    title: "Home Assistant",
    description: "Connect lights, scenes and sensors from your smart home.",
    icon: House,
    tone: "cyan",
  },
  {
    kind: "ssh",
    title: "Computer (SSH)",
    description: "Run commands on a server, NAS or another computer.",
    icon: Server,
    tone: "neutral",
  },
  {
    kind: "remote_desktop",
    title: "Remote desktop",
    description: "Let an agent see and control a workstation.",
    icon: Monitor,
    tone: "cyan",
  },
]

const KIND_TITLES: Record<string, string> = {
  android: "Android",
  homeassistant: "Home Assistant",
  ssh: "Computer (SSH)",
  remote_desktop: "Remote Desktop",
}

/**
 * Two-step Add Device sheet: pick the kind, then fill one short form. One
 * sheet at a time; a successful add closes it and lands on the new device.
 */
export function AddDeviceSheet({ open, onOpenChange }: AddDeviceSheetProps) {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [step, setStep] = React.useState<1 | 2>(1)
  const [kind, setKind] = React.useState<AddKind | null>(null)

  React.useEffect(() => {
    if (open) return
    setStep(1)
    setKind(null)
  }, [open])

  function choose(next: AddKind) {
    setKind(next)
    setStep(2)
  }

  function finish(
    detailId: string,
    message: string,
    options: FinishOptions = {}
  ) {
    void queryClient.invalidateQueries({ queryKey: ["devices"] })
    void queryClient.invalidateQueries({ queryKey: ["agents"] })
    void queryClient.invalidateQueries({ queryKey: ["activity"] })
    toastSuccess(message, options.description)
    onOpenChange(false)
    navigate(`/devices/${encodeURIComponent(detailId)}`, {
      state: options.state,
    })
  }

  const title =
    step === 1
      ? "Add Device"
      : (kind && KIND_TITLES[kind]) ||
        (kind && isHomeKind(kind) ? homeKindTitle(kind) : undefined) ||
        "Add Device"

  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      description={
        step === 1
          ? "Choose what you are adding. You will fill in one short form next."
          : undefined
      }
      steps={2}
      currentStep={step}
      leading={step === 1 ? "cancel" : "back"}
      onBack={() => {
        setStep(1)
        setKind(null)
      }}
      size="md"
    >
      {step === 1 ? (
        <StepOne onChoose={choose} />
      ) : (
        <StepTwo
          kind={kind}
          open={open}
          onFinish={finish}
        />
      )}
    </Sheet>
  )
}

function StepOne({ onChoose }: { onChoose: (kind: AddKind) => void }) {
  return (
    <div className="grid gap-4">
      <ListGroup label="Common devices">
        {PRIMARY_CHOICES.map((choice) => (
          <ListRow
            key={choice.kind}
            title={choice.title}
            subtitle={choice.description}
            leading={<IconTile icon={choice.icon} tone={choice.tone} size="md" />}
            onClick={() => onChoose(choice.kind)}
          />
        ))}
      </ListGroup>

      <div>
        <p className="mb-2 text-caption font-semibold tracking-wide text-ink-3 uppercase">
          More
        </p>
        <ListGroup label="More devices">
          {MORE_KINDS.map((choice) => {
            const visual = deviceVisual(choice.kind)
            return (
              <ListRow
                key={choice.kind}
                title={choice.title}
                subtitle={choice.description}
                leading={
                  <IconTile icon={visual.icon} tone={visual.tone} size="sm" />
                }
                onClick={() => onChoose(choice.kind)}
              />
            )
          })}
        </ListGroup>
      </div>
    </div>
  )
}

/* A distinct printer glyph without importing a second icon set. */

function StepTwo({
  kind,
  open,
  onFinish,
}: {
  kind: AddKind | null
  open: boolean
  onFinish: (detailId: string, message: string, options?: FinishOptions) => void
}) {
  const home = useHomeConfig(open && isHomeKind(kind))
  const ssh = useSshConfig(open && kind === "ssh")

  if (!kind) return null

  switch (kind) {
    case "android":
      return <AndroidForm onFinish={onFinish} />
    case "homeassistant":
      return <HomeAssistantForm onFinish={onFinish} />
    case "ssh":
      return ssh.data ? (
        <SshForm ssh={ssh.data} onFinish={onFinish} />
      ) : ssh.isError ? (
        <FormProblem message={messageOf(ssh.error)} />
      ) : (
        <SkeletonList rows={3} />
      )
    case "remote_desktop":
      return <RemoteDesktopForm onFinish={onFinish} />
    default:
      return home.data ? (
        <HomeTargetForm kind={kind as HomeTargetKind} home={home.data} onFinish={onFinish} />
      ) : home.isError ? (
        <FormProblem message={messageOf(home.error)} />
      ) : (
        <SkeletonList rows={3} />
      )
  }
}

function FormProblem({ message }: { message: string }) {
  return (
    <div className="rounded-xl border border-danger/40 bg-danger-bg px-3.5 py-3 text-caption text-danger-ink">
      {message}
    </div>
  )
}

/* ── Android ───────────────────────────────────────────────────────── */

function AndroidForm({
  onFinish,
}: {
  onFinish: (detailId: string, message: string, options?: FinishOptions) => void
}) {
  const scan = useAdbScan(true)
  const [pairing, setPairing] = React.useState<"no" | "yes">("no")
  const [name, setName] = React.useState("")
  const [host, setHost] = React.useState("")
  const [port, setPort] = React.useState("5555")
  const [pairPort, setPairPort] = React.useState("37000")
  const [code, setCode] = React.useState("")
  const [connectPort, setConnectPort] = React.useState("5555")
  const [errors, setErrors] = React.useState<Record<string, string>>({})
  const [formError, setFormError] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)

  function suggestion(device: AdbScanDevice) {
    const parsed = parseHostPort(device.serial)
    if (!parsed) return
    setHost(parsed.host)
    setPort(String(parsed.port))
    if (!name.trim()) setName((device.model || device.serial).slice(0, 60))
  }

  function validate(): Record<string, string> {
    const next: Record<string, string> = {}
    if (!name.trim() || name.trim().length > 60) {
      next.name = "Give the device a name of 1 to 60 characters."
    }
    if (!/^[a-zA-Z0-9.-]{1,253}$/.test(host.trim())) {
      next.host = "Use the device's IP address, for example 192.168.1.20."
    }
    if (!/^\d+$/.test(port.trim()) || Number(port) < 1 || Number(port) > 65535) {
      next.port = "Use a port between 1 and 65535, usually 5555."
    }
    if (pairing === "yes") {
      if (
        !/^\d+$/.test(pairPort.trim()) ||
        Number(pairPort) < 1 ||
        Number(pairPort) > 65535
      ) {
        next.pairPort = "Use the pairing port shown on the device."
      }
      if (!/^\d{6}$/.test(code.trim())) {
        next.code = "Enter the six-digit code shown on the device."
      }
      if (
        connectPort.trim() !== "" &&
        (!/^\d+$/.test(connectPort.trim()) ||
          Number(connectPort) < 1 ||
          Number(connectPort) > 65535)
      ) {
        next.connectPort = "Use a port between 1 and 65535, usually 5555."
      }
    }
    return next
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    const next = validate()
    setErrors(next)
    setFormError(null)
    if (Object.keys(next).length > 0) return
    setBusy(true)
    try {
      const result =
        pairing === "yes"
          ? await api.post<{ device: AdbDevice; connected: boolean; message: string }>(
              "/api/devices/adb/pair",
              {
                host: host.trim(),
                pairPort: Number(pairPort),
                code: code.trim(),
                ...(connectPort.trim() ? { connectPort: Number(connectPort) } : {}),
                name: name.trim(),
              }
            )
          : await api.post<{ device: AdbDevice; connected: boolean; message: string }>(
              "/api/devices/adb",
              { name: name.trim(), host: host.trim(), port: Number(port) }
            )
      if (result.connected) {
        onFinish(result.device.id, "Android device added.")
      } else {
        onFinish(result.device.id, "Android device saved.", {
          description:
            result.message ||
            "It will connect when wireless debugging is reachable.",
        })
      }
    } catch (error) {
      const message = messageOf(error)
      const lower = message.toLowerCase()
      if (lower.includes("name")) next.name = message
      else if (lower.includes("host")) next.host = message
      else if (lower.includes("pairing code")) next.code = message
      else if (lower.includes("pair port")) next.pairPort = message
      else if (lower.includes("connect port")) next.connectPort = message
      else if (lower.includes("port")) next.port = message
      setErrors({ ...next })
      if (Object.keys(next).length === 0) setFormError(message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <form onSubmit={submit} className="grid gap-4" noValidate>
      <ScanResults
        scan={scan}
        pairing={pairing === "yes"}
        onUse={suggestion}
      />

      <FieldGroup label="Is a pairing code showing on the device?">
        <SegmentedControl
          aria-label="Is a pairing code showing on the device?"
          options={[
            { value: "no", label: "No, it is already paired" },
            { value: "yes", label: "Yes, it shows a code" },
          ]}
          value={pairing}
          onValueChange={(value) => setPairing(value as "no" | "yes")}
          block
        />
        <p className="mt-1.5 text-caption text-ink-2">
          On the phone or TV, open Settings › Developer options › Wireless
          debugging.
        </p>
      </FieldGroup>

      <Field
        label="Device name"
        value={name}
        onChange={(event) => setName(event.target.value)}
        placeholder="Living room TV"
        error={errors.name}
        maxLength={60}
      />
      <div className="grid gap-4 sm:grid-cols-3">
        <Field
          label="IP address"
          value={host}
          onChange={(event) => setHost(event.target.value)}
          placeholder="192.168.1.20"
          error={errors.host}
          inputMode="decimal"
          autoComplete="off"
          containerClassName="sm:col-span-2"
        />
        {pairing === "yes" ? (
          <Field
            label="Pairing port"
            value={pairPort}
            onChange={(event) => setPairPort(event.target.value)}
            placeholder="37000"
            error={errors.pairPort}
            inputMode="numeric"
          />
        ) : (
          <Field
            label="Port"
            value={port}
            onChange={(event) => setPort(event.target.value)}
            placeholder="5555"
            error={errors.port}
            inputMode="numeric"
          />
        )}
      </div>

      {pairing === "yes" ? (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Pairing code"
            value={code}
            onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
            placeholder="123456"
            error={errors.code}
            inputMode="numeric"
            autoComplete="one-time-code"
            hint="Six digits, shown with the pairing port."
          />
          <Field
            label="Connect port"
            optional
            value={connectPort}
            onChange={(event) => setConnectPort(event.target.value)}
            placeholder="5555"
            error={errors.connectPort}
            inputMode="numeric"
            hint="Leave blank to finish pairing without connecting."
          />
        </div>
      ) : null}

      {formError ? <FormProblem message={formError} /> : null}

      <Button type="submit" size="lg" variant="primary" className="mt-2 w-full" loading={busy}>
        {pairing === "yes" ? "Pair Device" : "Add Device"}
      </Button>
    </form>
  )
}

function ScanResults({
  scan,
  pairing,
  onUse,
}: {
  scan: ReturnType<typeof useAdbScan>
  pairing: boolean
  onUse: (device: AdbScanDevice) => void
}) {
  if (scan.isLoading) {
    return (
      <div className="rounded-2xl border border-line bg-surface-2/40 px-4 py-3 text-caption text-ink-2">
        Looking for Android devices on this network…
      </div>
    )
  }
  if (scan.isError) {
    return (
      <div className="rounded-2xl border border-warn/35 bg-warn-bg px-4 py-3">
        <p className="text-small font-semibold text-warn-ink">
          Couldn’t scan for devices.
        </p>
        <p className="mt-1 text-caption text-ink-2">
          {friendlyScanError(messageOf(scan.error))}
        </p>
        <Button
          size="sm"
          variant="outline"
          className="mt-2"
          onClick={() => void scan.refetch()}
        >
          Try Again
        </Button>
      </div>
    )
  }
  const devices = scan.data?.devices ?? []
  if (devices.length === 0) {
    return (
      <div className="rounded-2xl border border-line bg-surface-2/40 px-4 py-3 text-caption text-ink-2">
        No Android devices answered a scan. You can still add one by its
        address below.
      </div>
    )
  }
  return (
    <div>
      <div className="mb-2 flex items-center gap-2">
        <Wifi className="size-3.5 text-ink-2" aria-hidden />
        <p className="text-caption font-semibold text-ink-2">
          Found on this network
        </p>
        {pairing ? (
          <StatusPill tone="off" dot={false}>
            Already paired
          </StatusPill>
        ) : null}
      </div>
      <ListGroup label="Android devices found on this network">
        {devices.map((device) => {
          const parsed = parseHostPort(device.serial)
          const online = device.state.toLowerCase() === "device"
          return (
            <ListRow
              key={device.serial}
              title={device.model || device.serial}
              subtitle={`${device.serial} · ${device.state}`}
              leading={<IconTile icon={Smartphone} tone="violet" size="sm" />}
              trailing={
                <span className="text-caption font-semibold text-brand-2">
                  {online ? "Use" : "Offline"}
                </span>
              }
              chevron={false}
              disabled={!parsed}
              onClick={parsed ? () => onUse(device) : undefined}
            />
          )
        })}
      </ListGroup>
    </div>
  )
}

/* ── Home Assistant ────────────────────────────────────────────────── */

function HomeAssistantForm({
  onFinish,
}: {
  onFinish: (detailId: string, message: string, options?: FinishOptions) => void
}) {
  const [url, setUrl] = React.useState("")
  const [token, setToken] = React.useState("")
  const [errors, setErrors] = React.useState<Record<string, string>>({})
  const [formError, setFormError] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    const next: Record<string, string> = {}
    if (!isHttpUrl(url.trim())) {
      next.url = "Use the address you open Home Assistant at, for example http://homeassistant.local:8123."
    }
    if (token.trim().length < 10) {
      next.token = "Paste the long-lived access token you created."
    }
    setErrors(next)
    setFormError(null)
    if (Object.keys(next).length > 0) return
    setBusy(true)
    try {
      await api.put("/api/devices/homeassistant", {
        url: url.trim(),
        token: token.trim(),
      })
      onFinish("homeassistant", "Home Assistant added.")
    } catch (error) {
      setFormError(messageOf(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form onSubmit={submit} className="grid gap-4" noValidate>
      <Field
        label="Home Assistant address"
        value={url}
        onChange={(event) => setUrl(event.target.value)}
        placeholder="http://homeassistant.local:8123"
        error={errors.url}
        hint="Include the port if you use one."
        autoFocus
      />
      <Field
        label="Long-lived access token"
        type="password"
        value={token}
        onChange={(event) => setToken(event.target.value)}
        placeholder="Paste the token"
        error={errors.token}
        autoComplete="off"
        hint="In Home Assistant, open your profile, then Security › Long-lived access tokens › Create token."
      />

      {formError ? <FormProblem message={formError} /> : null}

      <Button type="submit" size="lg" variant="primary" className="mt-2 w-full" loading={busy}>
        Add Home Assistant
      </Button>
    </form>
  )
}

/* ── SSH ───────────────────────────────────────────────────────────── */

function SshForm({
  ssh,
  onFinish,
}: {
  ssh: SshResponse
  onFinish: (detailId: string, message: string, options?: FinishOptions) => void
}) {
  const [name, setName] = React.useState("")
  const [host, setHost] = React.useState("")
  const [port, setPort] = React.useState("22")
  const [hostKey, setHostKey] = React.useState("")
  const [username, setUsername] = React.useState("")
  const [tier, setTier] = React.useState<"read" | "run" | "sudo">("read")
  const [actionPath, setActionPath] = React.useState("")
  const [errors, setErrors] = React.useState<Record<string, string>>({})
  const [formError, setFormError] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [keyFileName, setKeyFileName] = React.useState<string | null>(null)
  const fileRef = React.useRef<HTMLInputElement>(null)

  function validate(): Record<string, string> {
    const next: Record<string, string> = {}
    if (!name.trim() || name.trim().length > 80) {
      next.name = "Give the computer a name."
    }
    if (!/^[a-zA-Z0-9.-]{1,253}$/.test(host.trim())) {
      next.host = "Use the computer's private IP address."
    }
    if (!/^\d+$/.test(port.trim()) || Number(port) < 1 || Number(port) > 65535) {
      next.port = "Use a port between 1 and 65535, usually 22."
    }
    if (!extractEd25519HostKey(hostKey)) {
      next.hostKey =
        "Paste the ssh-ed25519 line printed by ssh-keyscan for this address."
    }
    if (
      !/^[a-z_][a-z0-9_-]{0,31}$/.test(username.trim()) ||
      username.trim() === "root"
    ) {
      next.username = "Use a lowercase, non-root login name."
    }
    if (actionPath.trim() && !isAbsolutePath(actionPath.trim())) {
      next.actionPath = "Use a full path like /usr/bin/uptime."
    }
    if (fileRef.current?.files?.[0] === undefined) {
      next.privateKey = "Choose the private key for this login."
    }
    return next
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    const next = validate()
    setErrors(next)
    setFormError(null)
    if (Object.keys(next).length > 0) return
    setBusy(true)
    try {
      const serverBase = slugify(name.trim(), "server", 48)
      const serverId = uniqueId(
        serverBase,
        ssh.config.servers.map((server) => server.id),
        48
      )
      const loginId = uniqueId(
        slugify(username.trim(), "login", 48),
        ssh.config.logins.map((login) => login.id),
        48
      )
      const actionList: SshAction[] = []
      if (actionPath.trim()) {
        const basename = actionPath.trim().split("/").filter(Boolean).at(-1) ?? "action"
        actionList.push({
          id: uniqueId(slugify(basename, "action", 48), actionList.map((a) => a.id), 48),
          mode: tier,
          argv: [actionPath.trim()],
        })
      }
      const config: SshConfig = {
        servers: [
          ...ssh.config.servers,
          {
            id: serverId,
            host: host.trim(),
            port: Number(port),
            hostKey: extractEd25519HostKey(hostKey)!,
          },
        ],
        logins: [
          ...ssh.config.logins,
          {
            id: loginId,
            serverId,
            username: username.trim(),
            tier,
            actions: actionList,
          },
        ],
        grants: ssh.config.grants,
      }
      const saved = await api.put<SshResponse>("/api/ssh", {
        revision: ssh.revision,
        config,
      })
      const file = fileRef.current?.files?.[0]
      if (!file) throw new Error("Choose the private key for this login.")
      const privateKey = await file.text()
      try {
        await api.put<SshResponse>(
          `/api/ssh/logins/${encodeURIComponent(loginId)}/credential`,
          { revision: saved.revision, privateKey }
        )
        onFinish(serverId, "Computer added.")
      } catch (error) {
        onFinish(serverId, "Computer saved.", {
          description: `${messageOf(error)} Import the key again from the device page.`,
        })
      }
    } catch (error) {
      const message = messageOf(error)
      const lower = message.toLowerCase()
      if (lower.includes("host key")) next.hostKey = message
      else if (lower.includes("username")) next.username = message
      else if (lower.includes("server") || lower.includes("host"))
        next.host = message
      else if (lower.includes("login")) next.username = message
      else if (lower.includes("action") || lower.includes("executable"))
        next.actionPath = message
      else if (lower.includes("private key")) next.privateKey = message
      setErrors({ ...next })
      if (Object.keys(next).length === 0) setFormError(message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <form onSubmit={submit} className="grid gap-4" noValidate>
      <Field
        label="Name"
        value={name}
        onChange={(event) => setName(event.target.value)}
        placeholder="dev-box"
        error={errors.name}
        autoFocus
        maxLength={80}
      />
      <div className="grid gap-4 sm:grid-cols-3">
        <Field
          label="Server address"
          value={host}
          onChange={(event) => setHost(event.target.value)}
          placeholder="192.168.1.40"
          error={errors.host}
          hint="A private IP address on your network."
          autoComplete="off"
          containerClassName="sm:col-span-2"
        />
        <Field
          label="Port"
          value={port}
          onChange={(event) => setPort(event.target.value)}
          placeholder="22"
          error={errors.port}
          inputMode="numeric"
        />
      </div>
      <Field
        label="Host key"
        value={hostKey}
        onChange={(event) => setHostKey(event.target.value)}
        placeholder="ssh-ed25519 AAAAC3Nza…"
        error={errors.hostKey}
        hint="Run ssh-keyscan on the gateway and paste the ssh-ed25519 line."
        autoComplete="off"
      />
      <Field
        label="Login name"
        value={username}
        onChange={(event) => setUsername(event.target.value)}
        placeholder="ofi_reader"
        error={errors.username}
        hint="A named, non-root account on that computer."
        autoComplete="off"
      />
      <FieldGroup label="What this login may do">
        <SegmentedControl
          aria-label="Permission for this login"
          options={[
            { value: "read", label: "Can read" },
            { value: "run", label: "Can run" },
            { value: "sudo", label: "Can use sudo" },
          ]}
          value={tier}
          onValueChange={(value) => setTier(value as "read" | "run" | "sudo")}
          block
        />
      </FieldGroup>
      <Field
        label="Allow one command"
        optional
        value={actionPath}
        onChange={(event) => setActionPath(event.target.value)}
        placeholder="/usr/bin/uptime"
        error={errors.actionPath}
        hint="An absolute path. Add more commands later under Settings › Advanced."
        autoComplete="off"
      />
      <FieldGroup
        label="Private key"
        hint="An OpenSSH Ed25519 private key. It is stored in the credential vault."
        error={errors.privateKey}
      >
        <input
          ref={fileRef}
          type="file"
          accept=".pem,.key,text/plain"
          className="sr-only"
          aria-label="Private key file"
          onChange={(event) =>
            setKeyFileName(event.target.files?.[0]?.name ?? null)
          }
        />
        <div className="flex flex-wrap items-center gap-2.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => fileRef.current?.click()}
          >
            {keyFileName ? "Choose Another Key…" : "Choose Key File…"}
          </Button>
          <span className="min-w-0 truncate text-caption text-ink-2">
            {keyFileName ?? "No file chosen"}
          </span>
        </div>
      </FieldGroup>

      {formError ? <FormProblem message={formError} /> : null}

      <Button type="submit" size="lg" variant="primary" className="mt-2 w-full" loading={busy}>
        Add Computer
      </Button>
    </form>
  )
}

/* ── Remote desktop ────────────────────────────────────────────────── */

function RemoteDesktopForm({
  onFinish,
}: {
  onFinish: (detailId: string, message: string, options?: FinishOptions) => void
}) {
  const [name, setName] = React.useState("")
  const [error, setError] = React.useState<string | null>(null)
  const [formError, setFormError] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (!name.trim() || name.trim().length > 60) {
      setError("Give the workstation a name of 1 to 60 characters.")
      return
    }
    setError(null)
    setFormError(null)
    setBusy(true)
    try {
      const pair = await api.post<DesktopPairResponse>("/api/desktop/pair", {
        name: name.trim(),
      })
      onFinish(pair.deviceId, "Pairing code ready.", {
        description: "Enter it in the OFI OFO companion app to finish pairing.",
        state: {
          pairCode: pair.pairCode,
          pairExpiresAt: pair.expiresAt,
          pairedName: name.trim(),
        },
      })
    } catch (error) {
      setFormError(messageOf(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form onSubmit={submit} className="grid gap-4" noValidate>
      <Field
        label="Workstation name"
        value={name}
        onChange={(event) => setName(event.target.value)}
        placeholder="Studio Mac"
        error={error ?? undefined}
        autoFocus
        maxLength={60}
        hint="You will get a one-time pairing code for the companion app."
      />
      {formError ? <FormProblem message={formError} /> : null}
      <Button type="submit" size="lg" variant="primary" className="mt-2 w-full" loading={busy}>
        Get Pairing Code
      </Button>
    </form>
  )
}
