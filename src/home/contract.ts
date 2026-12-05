export const HOME_TOOLS = {
  home_list_devices: ["entity", "scene", "android", "camera", "media", "speaker", "printer", "nas", "workspace", "browser", "desktop", "remote_desktop", "photos", "repo"],
  home_get_room_state: ["entity", "media"],
  home_get_events: ["entity"],
  home_run_scene: ["scene"],
  android_screenshot: ["android"],
  camera_snapshot: ["camera"],
  media_control: ["media"],
  home_announce: ["speaker"],
  printer_submit_job: ["printer"],
  nas_find_document: ["nas"],
  browser_read_shared_tab: ["browser"],
  browser_control: ["browser"],
  desktop_assist: ["desktop"],
  desktop_snapshot: ["remote_desktop"],
  desktop_read_controls: ["remote_desktop"],
  desktop_move: ["remote_desktop"],
  desktop_click: ["remote_desktop"],
  desktop_key: ["remote_desktop"],
  desktop_type: ["remote_desktop"],
  android_read_screen: ["android"],
  local_pick_file: ["workspace"],
  local_read_artifact: ["workspace"],
  photo_library_find: ["photos"],
  local_document_process: ["workspace"],
  local_transcribe_recording: ["workspace"],
  local_query_table: ["workspace"],
  local_repo_review: ["repo"],
  local_video_clip: ["workspace"],
  local_restore_file: ["workspace"],
  android_import_photos: ["workspace"],
  local_archive_inspect: ["workspace"],
  local_compare_documents: ["workspace"],
  local_video_contact_sheet: ["workspace"],
  local_search_mail_archive: ["workspace"],
  local_verify_copy: ["workspace"],
  local_redact_document: ["workspace"],
  local_ebook_lookup: ["workspace"],
} as const

export type HomeToolName = keyof typeof HOME_TOOLS
export const HOME_ROOM_PATTERN = /^[\p{L}\p{M}\p{N} _'\-.]+$/u

export const MEDIA_ACTIONS = ["play", "pause", "set_volume", "mute", "unmute", "power_on", "power_off", "select_source"] as const
export type MediaAction = typeof MEDIA_ACTIONS[number]

export type HomeTarget = { id: string; name: string; room: string } & (
  | { kind: "entity"; entityId: string; events?: boolean }
  | { kind: "scene"; entityId: string }
  | { kind: "android"; deviceId: string }
  | { kind: "camera"; entityId: string }
  | { kind: "media"; playback?: string; display?: string; audio?: string; actions: MediaAction[]; sources?: string[] }
  | { kind: "speaker"; players: string[]; ttsEntity: string }
  | { kind: "printer"; url: string }
  | { kind: "nas"; root: string }
  | { kind: "workspace"; root?: string; photoDeviceId?: string }
  | { kind: "browser"; endpoint: string; tokenEnv: string; origins: string[] }
  | { kind: "desktop"; windowId: string }
  | { kind: "remote_desktop"; deviceId: string }
  | { kind: "photos"; url: string; tokenEnv: string; albumId: string }
  | { kind: "repo"; root: string }
)

export interface WorkspaceArtifact {
  artifactId: string
  name: string
  size: number
}

export interface WorkspaceAccess {
  /** Read an artifact shared to this caller, or a relative path under an explicitly approved root. */
  open(targetId: string, file: string, maxBytes: number): Promise<{ name: string; bytes: Buffer }>
  publish(targetId: string, name: string, bytes: Uint8Array): Promise<WorkspaceArtifact>
  pick(targetId: string, message: string): Promise<WorkspaceArtifact | { requestId: string; status: "waiting" }>
}

export interface HomeConfig {
  targets: HomeTarget[]
  grants: Array<{ keyId: string; tool: HomeToolName; targets: string[] }>
}

export interface HomeAssistantState {
  state: string
  attributes: Record<string, unknown>
  lastUpdated: string | null
}

export interface HomeAssistantAdapter {
  state(entityId: string): Promise<HomeAssistantState>
  service(domain: string, service: string, data: Record<string, unknown>): Promise<void>
  snapshot(entityId: string): Promise<Uint8Array>
}

export interface HomeEvent {
  targetId: string
  at: number
  from: string
  to: string
}

export interface HomeEventHistory {
  events: HomeEvent[]
  connected: boolean
  /** Last known disconnection or service start, after which history may have a gap. */
  gapSince: number | null
  /** Start of the current uninterrupted subscription, if connected. */
  observedSince?: number | null
  /** Whether the requested window fits current coverage, retention, and the result limit. */
  complete?: boolean
}

export interface HomeToolContext {
  /** Only targets the caller may use with the current tool. */
  targets: readonly HomeTarget[]
  ha: HomeAssistantAdapter
  captureAndroid(deviceId: string): Promise<Uint8Array>
  events(targetIds: readonly string[], since: number, limit: number): HomeEventHistory
  workspace?: WorkspaceAccess
  principal?: string
}

export type HomeErrorCode = "unavailable" | "unsupported" | "offline" | "invalid" | "too_large" | "timeout"

export class HomeToolError extends Error {
  readonly code: HomeErrorCode

  constructor(code: HomeErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

export function requireHome(home: HomeToolContext | undefined): HomeToolContext {
  if (!home) throw new HomeToolError("unavailable", "This home tool is not configured.")
  return home
}

export function requireTarget<K extends HomeTarget["kind"]>(
  home: HomeToolContext,
  id: string,
  kind: K
): Extract<HomeTarget, { kind: K }> {
  const target = home.targets.find((entry): entry is Extract<HomeTarget, { kind: K }> =>
    entry.id === id && entry.kind === kind
  )
  if (!target) throw new HomeToolError("unavailable", "That target is not available.")
  return target
}

export const HOME_IMAGE_MAX_BYTES = 160 * 1024

export interface HomeImage {
  mimeType: "image/png" | "image/jpeg"
  data: string
  capturedAt: number
}

export function homeImage(bytes: Uint8Array, capturedAt: number): HomeImage {
  if (bytes.byteLength > HOME_IMAGE_MAX_BYTES) {
    throw new HomeToolError("too_large", "The device returned an image above the 160 KiB limit.")
  }
  const data = Buffer.from(bytes)
  const mimeType = data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
    ? "image/png"
    : data.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))
      ? "image/jpeg"
      : null
  if (!mimeType) throw new HomeToolError("unavailable", "The device did not return a PNG or JPEG.")
  return { mimeType, data: data.toString("base64"), capturedAt }
}
