import * as React from "react"
import { Button, Checkbox, Chip, Field, FieldGroup } from "@/components"
import { api } from "@/lib/api"
import {
  isAbsolutePath,
  isHttpUrl,
  messageOf,
  parseList,
  slugify,
  uniqueId,
} from "./form-utils"
import type {
  HomeResponse,
  HomeTarget,
  HomeTargetKind,
  MediaAction,
} from "./types"

const MEDIA_ACTIONS: Array<{ value: MediaAction; label: string }> = [
  { value: "play", label: "Play" },
  { value: "pause", label: "Pause" },
  { value: "set_volume", label: "Set volume" },
  { value: "mute", label: "Mute" },
  { value: "unmute", label: "Unmute" },
  { value: "power_on", label: "Power on" },
  { value: "power_off", label: "Power off" },
  { value: "select_source", label: "Select source" },
]

const ENTITY_ID = /^[a-z][a-z0-9_]{0,39}\.[a-z0-9_]{1,80}$/
const TOKEN_ENV = /^OFIOFO_COMPANION_[A-Z0-9_]+$/

export interface HomeTargetFormProps {
  kind: HomeTargetKind
  home: HomeResponse
  onFinish: (detailId: string, message: string) => void
}

/**
 * One short form for a home target. Only the fields that kind needs are shown;
 * the whole home document is sent back with the loaded revision.
 */
export function HomeTargetForm({ kind, home, onFinish }: HomeTargetFormProps) {
  const [name, setName] = React.useState("")
  const [room, setRoom] = React.useState("")
  const [entityId, setEntityId] = React.useState("")
  const [events, setEvents] = React.useState(false)
  const [deviceId, setDeviceId] = React.useState(
    kind === "android"
      ? (home.android[0]?.id ?? "")
      : kind === "remote_desktop"
        ? (home.desktop[0]?.id ?? "")
        : ""
  )
  const [photoDeviceId, setPhotoDeviceId] = React.useState("")
  const [playback, setPlayback] = React.useState("")
  const [display, setDisplay] = React.useState("")
  const [audio, setAudio] = React.useState("")
  const [actions, setActions] = React.useState<MediaAction[]>([
    "play",
    "pause",
    "set_volume",
  ])
  const [players, setPlayers] = React.useState("")
  const [ttsEntity, setTtsEntity] = React.useState("")
  const [root, setRoot] = React.useState("")
  const [url, setUrl] = React.useState("")
  const [tokenEnv, setTokenEnv] = React.useState("")
  const [origins, setOrigins] = React.useState("")
  const [albumId, setAlbumId] = React.useState("")
  const [windowId, setWindowId] = React.useState("")
  const [sourceText, setSourceText] = React.useState("")
  const [errors, setErrors] = React.useState<Record<string, string>>({})
  const [formError, setFormError] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)

  function toggleAction(action: MediaAction) {
    setActions((current) =>
      current.includes(action)
        ? current.filter((entry) => entry !== action)
        : [...current, action]
    )
  }

  function build(): { target: HomeTarget | null; errors: Record<string, string> } {
    const next: Record<string, string> = {}
    const trimmedName = name.trim()
    const trimmedRoom = room.trim()
    if (!trimmedName) next.name = "Give this device a name."
    else if (trimmedName.length > 80) next.name = "Use 80 characters or fewer."
    if (!trimmedRoom) next.room = "Name the room it is in, for example Living Room."

    const id = uniqueId(
      slugify(trimmedName, kind, 60),
      home.config.targets.map((target) => target.id),
      60
    )
    const common = { id, name: trimmedName, room: trimmedRoom }
    let target: HomeTarget | null = null

    switch (kind) {
      case "entity":
        if (!ENTITY_ID.test(entityId.trim())) {
          next.entityId = "Use a Home Assistant entity ID, for example light.kitchen."
        } else {
          target = { ...common, kind, entityId: entityId.trim(), events }
        }
        break
      case "scene":
        if (!ENTITY_ID.test(entityId.trim())) {
          next.entityId = "Use a scene or script entity ID, for example scene.movie_night."
        } else if (!/^(scene|script)\./.test(entityId.trim())) {
          next.entityId = "That must start with scene. or script."
        } else {
          target = { ...common, kind, entityId: entityId.trim() }
        }
        break
      case "camera":
        if (!ENTITY_ID.test(entityId.trim())) {
          next.entityId = "Use a camera entity ID, for example camera.front_door."
        } else if (!entityId.trim().startsWith("camera.")) {
          next.entityId = "That must start with camera."
        } else {
          target = { ...common, kind, entityId: entityId.trim() }
        }
        break
      case "android":
        if (!deviceId) next.deviceId = "Choose a paired Android device."
        else target = { ...common, kind, deviceId }
        break
      case "remote_desktop":
        if (!deviceId) next.deviceId = "Choose a paired remote desktop."
        else target = { ...common, kind, deviceId }
        break
      case "media": {
        const roles: { playback?: string; display?: string; audio?: string } = {}
        for (const [role, value] of [
          ["playback", playback],
          ["display", display],
          ["audio", audio],
        ] as const) {
          if (!value.trim()) continue
          if (!ENTITY_ID.test(value.trim()) || !value.trim().startsWith("media_player.")) {
            next[role] = "Use a media_player entity ID."
          } else {
            roles[role] = value.trim()
          }
        }
        if (Object.keys(roles).length === 0) {
          next.playback = "Add at least one media player entity."
        }
        if (actions.length === 0) next.actions = "Choose at least one action."
        if (Object.keys(next).length === 0) {
          const sourceList = parseList(sourceText)
          target = {
            ...common,
            kind,
            ...roles,
            actions,
            ...(sourceList.length ? { sources: sourceList } : {}),
          }
        }
        break
      }
      case "speaker": {
        const list = parseList(players)
        if (list.length === 0) {
          next.players = "Add at least one media_player entity."
        } else {
          for (const player of list) {
            if (!ENTITY_ID.test(player) || !player.startsWith("media_player.")) {
              next.players = "Every player must be a media_player entity ID."
            }
          }
        }
        if (!ENTITY_ID.test(ttsEntity.trim()) || !ttsEntity.trim().startsWith("tts.")) {
          next.ttsEntity = "Use a tts entity ID, for example tts.home_assistant_cloud."
        }
        if (Object.keys(next).length === 0) {
          target = { ...common, kind, players: list, ttsEntity: ttsEntity.trim() }
        }
        break
      }
      case "printer":
        if (!/^ipps?:\/\/[^/\s]+\/./.test(url.trim())) {
          next.url = "Use an IPP address with a printer path, for example ipp://192.168.1.50/ipp/print."
        } else {
          target = { ...common, kind, url: url.trim() }
        }
        break
      case "nas":
      case "repo":
        if (!isAbsolutePath(root.trim())) {
          next.root = "Use a full absolute folder path on the gateway."
        } else {
          target = { ...common, kind, root: root.trim() }
        }
        break
      case "workspace": {
        if (root.trim() && !isAbsolutePath(root.trim())) {
          next.root = "Use an absolute folder path, or leave it blank."
          break
        }
        target = {
          ...common,
          kind,
          ...(root.trim() ? { root: root.trim() } : {}),
          ...(photoDeviceId ? { photoDeviceId } : {}),
        }
        break
      }
      case "browser": {
        if (!isHttpUrl(url.trim())) {
          next.endpoint = "Use an HTTP(S) address for the browser companion."
        }
        if (!TOKEN_ENV.test(tokenEnv.trim())) {
          next.tokenEnv = "Use an OFIOFO_COMPANION_ environment variable name."
        }
        const list = parseList(origins)
        if (list.length === 0) {
          next.origins = "Add at least one allowed origin."
        }
        for (const origin of list) {
          try {
            const parsed = new URL(origin)
            if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
              next.origins = "Origins are scheme and host only, for example https://app.example.com."
            }
          } catch {
            next.origins = "Every origin must be a URL, for example https://app.example.com."
          }
        }
        if (Object.keys(next).length === 0) {
          target = {
            ...common,
            kind,
            endpoint: url.trim(),
            tokenEnv: tokenEnv.trim(),
            origins: list,
          }
        }
        break
      }
      case "photos": {
        if (!isHttpUrl(url.trim())) next.url = "Use your Immich address, for example https://photos.example.com."
        if (!TOKEN_ENV.test(tokenEnv.trim())) {
          next.tokenEnv = "Use an OFIOFO_COMPANION_ environment variable name."
        }
        if (!/^[0-9a-f-]{36}$/i.test(albumId.trim())) {
          next.albumId = "Use the album UUID from Immich."
        }
        if (Object.keys(next).length === 0) {
          target = {
            ...common,
            kind,
            url: url.trim(),
            tokenEnv: tokenEnv.trim(),
            albumId: albumId.trim(),
          }
        }
        break
      }
      case "desktop":
        if (!/^0x[0-9a-f]{1,8}$/i.test(windowId.trim())) {
          next.windowId = "Use an X11 window ID like 0x3a00007."
        } else {
          target = { ...common, kind, windowId: windowId.trim() }
        }
        break
    }

    return { target, errors: next }
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    const result = build()
    setErrors(result.errors)
    setFormError(null)
    if (!result.target) return
    setBusy(true)
    try {
      await api.put<HomeResponse>("/api/home", {
        revision: home.revision,
        config: {
          targets: [...home.config.targets, result.target],
          grants: home.config.grants,
        },
      })
      onFinish(result.target.id, `${result.target.name} added.`)
    } catch (error) {
      const message = messageOf(error)
      setFormError(message)
      mapServerError(message)
    } finally {
      setBusy(false)
    }
  }

  function mapServerError(message: string) {
    const lower = message.toLowerCase()
    if (lower.includes("room")) setErrors((current) => ({ ...current, room: message }))
    else if (lower.includes("name")) setErrors((current) => ({ ...current, name: message }))
    else if (lower.includes("entity")) setErrors((current) => ({ ...current, entityId: message }))
    else if (lower.includes("url") || lower.includes("address")) {
      setErrors((current) => ({ ...current, url: message }))
    } else if (lower.includes("root") || lower.includes("path")) {
      setErrors((current) => ({ ...current, root: message }))
    } else if (lower.includes("player")) {
      setErrors((current) => ({ ...current, players: message }))
    } else if (lower.includes("token") || lower.includes("variable")) {
      setErrors((current) => ({ ...current, tokenEnv: message }))
    } else if (lower.includes("album")) {
      setErrors((current) => ({ ...current, albumId: message }))
    } else if (lower.includes("window")) {
      setErrors((current) => ({ ...current, windowId: message }))
    }
  }

  const title = kindTitle(kind)

  return (
    <form onSubmit={submit} className="grid gap-4" noValidate>
      <Field
        label="Name"
        value={name}
        onChange={(event) => setName(event.target.value)}
        placeholder={namePlaceholder(kind)}
        error={errors.name}
        autoFocus
        maxLength={80}
      />
      <Field
        label="Room"
        value={room}
        onChange={(event) => setRoom(event.target.value)}
        placeholder="Living Room"
        error={errors.room}
        hint="Where this device is, so agents can talk about it plainly."
        maxLength={80}
      />

      {renderSpecificFields()}

      {formError ? (
        <p role="alert" className="rounded-xl border border-danger/40 bg-danger-bg px-3.5 py-2.5 text-caption text-danger-ink">
          {formError}
        </p>
      ) : null}

      <Button type="submit" size="lg" variant="primary" className="mt-2 w-full" loading={busy}>
        Add {title}
      </Button>
    </form>
  )

  function renderSpecificFields() {
    switch (kind) {
      case "entity":
      case "scene":
      case "camera":
        return (
          <>
            <Field
              label="Entity ID"
              value={entityId}
              onChange={(event) => setEntityId(event.target.value)}
              placeholder={
                kind === "scene"
                  ? "scene.movie_night"
                  : kind === "camera"
                    ? "camera.front_door"
                    : "light.kitchen"
              }
              error={errors.entityId}
              hint="Copy it from Home Assistant › Settings › Entities."
            />
            {kind === "entity" ? (
              <label className="flex items-start gap-2.5 rounded-xl border border-line bg-surface-2/40 px-3.5 py-3">
                <Checkbox
                  checked={events}
                  onCheckedChange={setEvents}
                  aria-label="Include event history"
                  className="mt-0.5"
                />
                <span>
                  <span className="block text-small font-semibold text-ink">
                    Include event history
                  </span>
                  <span className="block text-caption text-ink-2">
                    Let agents read recent on/off changes for this entity.
                  </span>
                </span>
              </label>
            ) : null}
          </>
        )
      case "android":
      case "remote_desktop": {
        const devices =
          kind === "android" ? home.android : home.desktop
        return (
          <FieldGroup
            label="Paired device"
            hint={
              devices.length === 0
                ? kind === "android"
                  ? "Pair an Android device first, then come back."
                  : "Pair a remote desktop first, then come back."
                : undefined
            }
            error={errors.deviceId}
          >
            <div className="flex flex-wrap gap-2">
              {devices.map((device) => (
                <Chip
                  key={device.id}
                  appearance={deviceId === device.id ? "selected" : "ghost"}
                  onClick={() => setDeviceId(device.id)}
                >
                  {device.name}
                </Chip>
              ))}
            </div>
          </FieldGroup>
        )
      }
      case "media":
        return (
          <>
            <Field
              label="Playback entity"
              value={playback}
              onChange={(event) => setPlayback(event.target.value)}
              placeholder="media_player.living_room"
              error={errors.playback}
              hint="At least one of playback, display or audio is needed."
            />
            <Field
              label="Display entity"
              optional
              value={display}
              onChange={(event) => setDisplay(event.target.value)}
              placeholder="media_player.tv"
              error={errors.display}
            />
            <Field
              label="Audio entity"
              optional
              value={audio}
              onChange={(event) => setAudio(event.target.value)}
              placeholder="media_player.speaker"
              error={errors.audio}
            />
            <FieldGroup label="Actions" error={errors.actions}>
              <div className="flex flex-wrap gap-2">
                {MEDIA_ACTIONS.map((action) => (
                  <Chip
                    key={action.value}
                    appearance={actions.includes(action.value) ? "selected" : "ghost"}
                    onClick={() => toggleAction(action.value)}
                  >
                    {action.label}
                  </Chip>
                ))}
              </div>
            </FieldGroup>
            <Field
              label="Sources"
              optional
              value={sourceText}
              onChange={(event) => setSourceText(event.target.value)}
              placeholder="HDMI 1, Netflix"
              hint="Comma separated input names agents may switch to."
            />
          </>
        )
      case "speaker":
        return (
          <>
            <Field
              label="Media players"
              value={players}
              onChange={(event) => setPlayers(event.target.value)}
              placeholder="media_player.kitchen, media_player.hall"
              error={errors.players}
              hint="Comma separated media_player entity IDs."
            />
            <Field
              label="Text-to-speech entity"
              value={ttsEntity}
              onChange={(event) => setTtsEntity(event.target.value)}
              placeholder="tts.home_assistant_cloud"
              error={errors.ttsEntity}
            />
          </>
        )
      case "printer":
        return (
          <Field
            label="Printer address"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            placeholder="ipp://192.168.1.50/ipp/print"
            error={errors.url}
            hint="The IPP address, including the printer path."
          />
        )
      case "nas":
        return (
          <Field
            label="Folder path"
            value={root}
            onChange={(event) => setRoot(event.target.value)}
            placeholder="/mnt/nas/documents"
            error={errors.root}
            hint="An absolute folder path on this gateway."
          />
        )
      case "repo":
        return (
          <Field
            label="Repository path"
            value={root}
            onChange={(event) => setRoot(event.target.value)}
            placeholder="/home/you/projects/site"
            error={errors.root}
            hint="An absolute path to a Git checkout on this gateway."
          />
        )
      case "workspace":
        return (
          <>
            <Field
              label="Folder path"
              optional
              value={root}
              onChange={(event) => setRoot(event.target.value)}
              placeholder="/home/you/workspace"
              error={errors.root}
              hint="Agents can ask for a file from here. Leave blank to share only uploaded files."
            />
            <FieldGroup
              label="Photo device"
              optional
              hint="Let agents import photos from a paired Android device."
            >
              <div className="flex flex-wrap gap-2">
                <Chip
                  appearance={photoDeviceId === "" ? "selected" : "ghost"}
                  onClick={() => setPhotoDeviceId("")}
                >
                  None
                </Chip>
                {home.android.map((device) => (
                  <Chip
                    key={device.id}
                    appearance={photoDeviceId === device.id ? "selected" : "ghost"}
                    onClick={() => setPhotoDeviceId(device.id)}
                  >
                    {device.name}
                  </Chip>
                ))}
              </div>
            </FieldGroup>
          </>
        )
      case "browser":
        return (
          <>
            <Field
              label="Companion address"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              placeholder="https://127.0.0.1:9443"
              error={errors.endpoint}
              hint="The browser companion's HTTP(S) address."
            />
            <Field
              label="Token variable"
              value={tokenEnv}
              onChange={(event) => setTokenEnv(event.target.value)}
              placeholder="OFIOFO_COMPANION_TOKEN"
              error={errors.tokenEnv}
              hint="The environment variable holding its token."
            />
            <Field
              label="Allowed origins"
              value={origins}
              onChange={(event) => setOrigins(event.target.value)}
              placeholder="https://app.example.com, http://localhost:3000"
              error={errors.origins}
              hint="Comma separated sites the agent may read."
            />
          </>
        )
      case "photos":
        return (
          <>
            <Field
              label="Immich address"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              placeholder="https://photos.example.com"
              error={errors.url}
            />
            <Field
              label="Token variable"
              value={tokenEnv}
              onChange={(event) => setTokenEnv(event.target.value)}
              placeholder="OFIOFO_COMPANION_IMMICH"
              error={errors.tokenEnv}
              hint="The environment variable holding the Immich API key."
            />
            <Field
              label="Album ID"
              value={albumId}
              onChange={(event) => setAlbumId(event.target.value)}
              placeholder="0f5c…"
              error={errors.albumId}
              hint="The album UUID from Immich."
            />
          </>
        )
      case "desktop":
        return (
          <Field
            label="Window ID"
            value={windowId}
            onChange={(event) => setWindowId(event.target.value)}
            placeholder="0x3a00007"
            error={errors.windowId}
            hint="Find it with xdotool search --name on the desktop."
          />
        )
    }
  }
}

function kindTitle(kind: HomeTargetKind): string {
  switch (kind) {
    case "entity":
      return "Smart Home Device"
    case "scene":
      return "Scene"
    case "camera":
      return "Camera"
    case "android":
      return "Android Target"
    case "remote_desktop":
      return "Remote Desktop Target"
    case "media":
      return "Media Player"
    case "speaker":
      return "Speaker"
    case "printer":
      return "Printer"
    case "nas":
      return "NAS"
    case "workspace":
      return "Workspace"
    case "repo":
      return "Repository"
    case "browser":
      return "Browser"
    case "photos":
      return "Photos"
    case "desktop":
      return "Desktop App"
  }
}

function namePlaceholder(kind: HomeTargetKind): string {
  switch (kind) {
    case "printer":
      return "Office printer"
    case "nas":
      return "Home NAS"
    case "workspace":
      return "Shared workspace"
    case "repo":
      return "Website repo"
    case "camera":
      return "Front door camera"
    case "speaker":
      return "Kitchen speaker"
    default:
      return "Living room TV"
  }
}
