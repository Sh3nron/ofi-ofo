/**
 * Shapes the Devices feature reads from the gateway. These mirror
 * docs/ux-build/api-contract.md; IDs are opaque and never parsed.
 */

export type DeviceStatusValue = "online" | "offline" | "warning" | "unknown"
export type DeviceDetailType =
  | "adb"
  | "homeassistant"
  | "home_target"
  | "ssh"
  | "desktop"

export interface DeviceSummaryRow {
  id: string
  name: string
  type: string
  kind: string
  status: DeviceStatusValue
  statusText: string
  callsToday: number
  agentsWithAccess: number
  detailId: string
  detailType: DeviceDetailType
  accessItemId?: string
  room?: string
}

export interface AdbDevice {
  id: string
  name: string
  host: string
  port: number
  serial?: string
  allowPackages?: string[]
  createdAt: number
  pairedAt?: number
}

export interface DevicesConfigResponse {
  adb: AdbDevice[]
  homeAssistant: { url: string | null; configured: boolean }
}

export interface AdbScanDevice {
  serial: string
  state: string
  model?: string
}

export interface PublicAgentKey {
  id: string
  name: string
  role: "operator" | "viewer"
  tools: "*" | string[]
  createdAt: number
  lastUsedAt?: number
  revokedAt?: number
}

export interface AccessToolView {
  name: string
  title: string
  description: string
  effect: "read" | "write"
}

export interface AccessSelection {
  id: string
  name: string
  type: string
  kind: string
  room?: string
  tools: string[]
  ssh?: { read: string[]; run: string[]; sudo: string[] }
}

export interface KeyAccessView {
  keyId: string
  role: "operator" | "viewer"
  items: AccessSelection[]
  revision: { home: string; ssh: string }
}

export interface AuditEntry {
  /** Stable server id; absent on entries written before ids existed. */
  id?: string
  at: number
  tool: string
  effect: "read" | "write"
  via: "local" | "cloud"
  caller: string
  keyId?: string
  item?: string
  ok: boolean
  durationMs: number
  error?: string
}

export interface ActivityBucket {
  at: number
  calls: number
  errors: number
}

export interface ActivityStats {
  range: string
  buckets: ActivityBucket[]
  total: number
  errors: number
  previousTotal: number
  byItem: Array<{ id: string; name: string; calls: number }>
  byTool: Array<{ tool: string; calls: number }>
}

export interface WorkspaceRequestView {
  requestId: string
  targetId: string
  targetName: string | null
  hasRoot: boolean
  message: string
  requestedBy: string
  createdAt: number
  expiresAt: number
}

export interface WorkspaceRequestsResponse {
  requests: WorkspaceRequestView[]
}

export interface WorkspaceArtifactView {
  artifactId: string
  name: string
  size: number
}

export interface WorkspaceUpload {
  uploadId: string
  chunkMaxBytes: number
  maxBytes: number
  expiresAt: number
}

export type SshMode = "read" | "run" | "sudo"

export interface SshServer {
  id: string
  host: string
  port: number
  hostKey: string
}

export interface SshAction {
  id: string
  mode: SshMode
  argv: string[]
}

export interface SshLogin {
  id: string
  serverId: string
  username: string
  tier: SshMode
  actions: SshAction[]
}

export interface SshGrant {
  keyId: string
  targetId: string
  read: string[]
  run: string[]
  sudo: string[]
}

export interface SshConfig {
  servers: SshServer[]
  logins: SshLogin[]
  grants: SshGrant[]
}

export interface SshResponse {
  config: SshConfig
  revision: string
  keys: Array<{ id: string; name: string; role: "operator" | "viewer"; tools: "*" | string[] }>
  credentials: Array<{ targetId: string; present: boolean }>
}

export interface DesktopShare {
  mode: "view" | "control"
  keyId: string
}

export interface DesktopDevice {
  id: string
  name: string
  paired: boolean
  share: DesktopShare | null
}

export interface DesktopPairResponse {
  deviceId: string
  pairCode: string
  expiresAt: number
}

export type MediaAction =
  | "play"
  | "pause"
  | "set_volume"
  | "mute"
  | "unmute"
  | "power_on"
  | "power_off"
  | "select_source"

export interface HomeTargetBase {
  id: string
  name: string
  room: string
}

export type HomeTarget =
  | (HomeTargetBase & { kind: "entity"; entityId: string; events?: boolean })
  | (HomeTargetBase & { kind: "scene"; entityId: string })
  | (HomeTargetBase & { kind: "android"; deviceId: string })
  | (HomeTargetBase & { kind: "camera"; entityId: string })
  | (HomeTargetBase & {
      kind: "media"
      playback?: string
      display?: string
      audio?: string
      actions: MediaAction[]
      sources?: string[]
    })
  | (HomeTargetBase & {
      kind: "speaker"
      players: string[]
      ttsEntity: string
    })
  | (HomeTargetBase & { kind: "printer"; url: string })
  | (HomeTargetBase & { kind: "nas"; root: string })
  | (HomeTargetBase & {
      kind: "workspace"
      root?: string
      photoDeviceId?: string
    })
  | (HomeTargetBase & { kind: "browser"; endpoint: string; tokenEnv: string; origins: string[] })
  | (HomeTargetBase & { kind: "desktop"; windowId: string })
  | (HomeTargetBase & { kind: "remote_desktop"; deviceId: string })
  | (HomeTargetBase & {
      kind: "photos"
      url: string
      tokenEnv: string
      albumId: string
    })
  | (HomeTargetBase & { kind: "repo"; root: string })

export interface HomeGrant {
  keyId: string
  tool: string
  targets: string[]
}

export interface HomeConfig {
  targets: HomeTarget[]
  grants: HomeGrant[]
}

export interface HomeResponse {
  config: HomeConfig
  revision: string
  keys: Array<{ id: string; name: string; role: "operator" | "viewer" }>
  android: Array<{ id: string; name: string }>
  desktop: Array<{ id: string; name: string }>
}

/** Home target kinds a person can add from the Add Device sheet. */
export type HomeTargetKind = HomeTarget["kind"]

export type AddKind =
  | "android"
  | "homeassistant"
  | "ssh"
  | "remote_desktop"
  | HomeTargetKind

export interface KeyAccessEntry {
  key: PublicAgentKey
  access: KeyAccessView
}
