import { randomUUID } from "node:crypto"
import { constants as fsConstants } from "node:fs"
import {
  lstat,
  mkdir,
  open,
  readFile,
  readlink,
  realpath,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import type { FileHandle } from "node:fs/promises"
import path from "node:path"
import {
  HomeToolError,
  type HomeTarget,
  type WorkspaceAccess,
  type WorkspaceArtifact,
} from "./contract.ts"

/**
 * Shared gateway workspace service.
 *
 * One service instance (owned by the app) stores private artifacts on disk
 * under a gateway-controlled directory and brokers the dashboard approval
 * queue behind `local_pick_file`. A scoped `WorkspaceAccess` is minted per
 * caller: every operation is bound to one principal (`key:<id>` or
 * `session:<id>`) and to the workspace targets that caller was granted for
 * the tool being run, so artifacts can only be read back by the principal
 * and target they were created for. The only files ever read by path are
 * relative paths under a workspace target's explicitly configured root,
 * revalidated on every read with no symlink escape.
 *
 * Bounds (all enforced here, not just in callers): stored artifacts are
 * capped at 16 MiB, dashboard uploads arrive in chunks of at most 256 KiB
 * decoded (well under the 1 MiB JSON request parser cap) up to the same
 * 16 MiB, pending requests are capped per principal and in total, and
 * artifacts, requests and uploads expire (24 h / 24 h / 1 h by default).
 * Expiry is swept on every operation and on an interval when enabled;
 * nothing here claims a stronger lifetime than those sweeps provide.
 */

export const WORKSPACE_MAX_ARTIFACT_BYTES = 16 * 1024 * 1024
export const WORKSPACE_MAX_OPEN_BYTES = WORKSPACE_MAX_ARTIFACT_BYTES
export const WORKSPACE_MAX_CHUNK_BYTES = 1024 * 1024
export const WORKSPACE_UPLOAD_CHUNK_MAX_BYTES = 256 * 1024
export const WORKSPACE_REQUEST_TTL_MS = 24 * 60 * 60_000
export const WORKSPACE_ARTIFACT_TTL_MS = 24 * 60 * 60_000
export const WORKSPACE_UPLOAD_TTL_MS = 60 * 60_000
export const WORKSPACE_MAX_PENDING_PER_PRINCIPAL = 20
export const WORKSPACE_MAX_PENDING_TOTAL = 200
export const WORKSPACE_MAX_MESSAGE_LENGTH = 300
export const WORKSPACE_DEFAULT_MAX_ARTIFACTS_PER_PRINCIPAL = 200
export const WORKSPACE_DEFAULT_MAX_BYTES_PER_PRINCIPAL = 256 * 1024 * 1024

const MAX_UPLOADS_TOTAL = 100
const MAX_UPLOADS_PER_OWNER = 20
const MAX_LOADED_RECORDS = 10_000

const UUID_PATTERN =
  "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
const ARTIFACT_ID_PATTERN = new RegExp(`^art_${UUID_PATTERN}$`)
const REQUEST_ID_PATTERN = new RegExp(`^req_${UUID_PATTERN}$`)
const UPLOAD_ID_PATTERN = new RegExp(`^upl_${UUID_PATTERN}$`)
const PRINCIPAL_PATTERN = /^(key|session):[A-Za-z0-9_-]{1,120}$/

export interface WorkspaceChunk {
  name: string
  size: number
  offset: number
  bytes: Buffer
  nextOffset: number
}

/** A caller-scoped workspace plus chunked artifact reads for read tools. */
export interface ScopedWorkspaceAccess extends WorkspaceAccess {
  readChunk(
    targetId: string,
    artifactId: string,
    offset: number,
    maxBytes: number
  ): Promise<WorkspaceChunk>
}

export interface PendingWorkspaceRequest {
  requestId: string
  targetId: string
  message: string
  /** Internal principal (`key:…` / `session:…`); dashboard routes map it to a display label. */
  principal: string
  createdAt: number
  expiresAt: number
  status: "waiting"
}

export interface WorkspaceApprovalInfo {
  requestId: string
  principal: string
  targetId: string
  message: string
  /** Workspace target root captured when the request was created ("" when none). */
  rootBinding: string
}

export type WorkspaceApprover = (
  info: WorkspaceApprovalInfo
) => boolean | Promise<boolean>

export class WorkspaceApprovalDeniedError extends HomeToolError {
  constructor() {
    super(
      "invalid",
      "This workspace request can no longer be approved because access to its target has changed."
    )
    this.name = "WorkspaceApprovalDeniedError"
  }
}

export interface WorkspaceServiceOptions {
  /** Gateway-controlled private storage directory (created on first use). */
  rootDir: string
  now?: () => number
  /** Live workspace targets, for mounted roots and approval binding checks. */
  getTargets?: () => readonly HomeTarget[]
  /** Live recheck run before any approval; returning false denies the request. */
  authorizeApproval?: WorkspaceApprover
  maxArtifactBytes?: number
  maxOpenBytes?: number
  maxChunkBytes?: number
  uploadChunkMaxBytes?: number
  requestTtlMs?: number
  artifactTtlMs?: number
  uploadTtlMs?: number
  maxPendingPerPrincipal?: number
  maxPendingTotal?: number
  maxArtifactsPerPrincipal?: number
  maxBytesPerPrincipal?: number
  sweepIntervalMs?: number
  /** Called after a workspace request is created, decided or expires. */
  onRequestsChanged?: () => void
}

export interface WorkspaceService {
  forPrincipal(
    principal: string,
    targets: readonly HomeTarget[]
  ): ScopedWorkspaceAccess
  listRequests(): Promise<PendingWorkspaceRequest[]>
  approveRequest(
    requestId: string,
    decision: { artifactId?: string; relativePath?: string },
    approverPrincipal: string
  ): Promise<{
    requestId: string
    status: "approved"
    targetId: string
    artifactId: string
    name: string
    size: number
  }>
  denyRequest(
    requestId: string,
    approverPrincipal: string
  ): Promise<{ requestId: string; status: "denied"; targetId: string }>
  createUpload(
    ownerPrincipal: string,
    input?: { requestId?: string; targetId?: string }
  ): Promise<{
    uploadId: string
    chunkMaxBytes: number
    maxBytes: number
    expiresAt: number
  }>
  appendUploadChunk(
    uploadId: string,
    ownerPrincipal: string,
    offset: number,
    bytes: Uint8Array
  ): Promise<{ uploadId: string; offset: number; size: number }>
  completeUpload(
    uploadId: string,
    ownerPrincipal: string,
    name: string
  ): Promise<WorkspaceArtifact>
  abortUpload(uploadId: string, ownerPrincipal: string): Promise<void>
  close(): Promise<void>
}

type ArtifactRecord = {
  artifactId: string
  kind: "stored" | "path"
  principal: string
  targetId: string
  name: string
  size: number
  createdAt: number
  expiresAt: number
  relativePath?: string
  rootBinding?: string
  canonicalRoot?: string
}

type RequestRecord = {
  requestId: string
  principal: string
  targetId: string
  message: string
  status: "waiting" | "approved" | "denied" | "expired"
  artifactId?: string
  rootBinding: string
  createdAt: number
  expiresAt: number
}

type UploadRecord = {
  uploadId: string
  ownerPrincipal: string
  requestId?: string
  targetId?: string
  size: number
  createdAt: number
  expiresAt: number
}

function unavailable(message = "That workspace is not available."): HomeToolError {
  return new HomeToolError("unavailable", message)
}

function targetUnavailable(): HomeToolError {
  return new HomeToolError("unavailable", "That target is not available.")
}

function artifactUnavailable(): HomeToolError {
  return new HomeToolError("unavailable", "That artifact is not available.")
}

function cleanPrincipal(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return PRINCIPAL_PATTERN.test(trimmed) ? trimmed : null
}

function cleanTargetId(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 200 || /[\s\u0000-\u001f\u007f-\u009f/\\]/.test(trimmed)) {
    return null
  }
  return trimmed
}

function cleanMessage(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (
    !trimmed ||
    Array.from(trimmed).length > WORKSPACE_MAX_MESSAGE_LENGTH ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f-\u009f]/.test(trimmed)
  ) {
    return null
  }
  return trimmed
}

function cleanName(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (
    !trimmed ||
    Array.from(trimmed).length > 255 ||
    trimmed === "." ||
    trimmed === ".." ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f-\u009f/\\]/.test(trimmed)
  ) {
    return null
  }
  return trimmed
}

function cleanRelativePath(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (
    !trimmed ||
    trimmed.length > 1024 ||
    trimmed.startsWith("/") ||
    trimmed.includes("\\") ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f-\u009f]/.test(trimmed)
  ) {
    return null
  }
  const segments = trimmed.split("/")
  if (segments.some((s) => !s || s === "." || s === "..")) return null
  return segments.join("/")
}

function positiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error("workspace numeric limits must be positive integers")
  }
  return value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseArtifactRecord(value: unknown): ArtifactRecord | null {
  if (!isRecord(value)) return null
  const artifactId = value.artifactId
  const kind = value.kind
  const principal = cleanPrincipal(value.principal)
  const targetId = cleanTargetId(value.targetId)
  const name = cleanName(value.name)
  const size = value.size
  const createdAt = value.createdAt
  const expiresAt = value.expiresAt
  if (
    typeof artifactId !== "string" ||
    !ARTIFACT_ID_PATTERN.test(artifactId) ||
    (kind !== "stored" && kind !== "path") ||
    !principal ||
    !targetId ||
    !name ||
    typeof size !== "number" ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    typeof createdAt !== "number" ||
    !Number.isFinite(createdAt) ||
    typeof expiresAt !== "number" ||
    !Number.isFinite(expiresAt)
  ) {
    return null
  }
  const record: ArtifactRecord = {
    artifactId,
    kind,
    principal,
    targetId,
    name,
    size,
    createdAt,
    expiresAt,
  }
  if (kind === "path") {
    const relativePath = cleanRelativePath(value.relativePath)
    const rootBinding = value.rootBinding
    const canonicalRoot = value.canonicalRoot
    if (
      !relativePath ||
      typeof rootBinding !== "string" ||
      !rootBinding ||
      typeof canonicalRoot !== "string" ||
      !canonicalRoot
    ) {
      return null
    }
    record.relativePath = relativePath
    record.rootBinding = rootBinding
    record.canonicalRoot = canonicalRoot
  }
  return record
}

function parseRequestRecord(value: unknown): RequestRecord | null {
  if (!isRecord(value)) return null
  const requestId = value.requestId
  const principal = cleanPrincipal(value.principal)
  const targetId = cleanTargetId(value.targetId)
  const message = cleanMessage(value.message)
  const status = value.status
  const rootBinding = value.rootBinding
  const createdAt = value.createdAt
  const expiresAt = value.expiresAt
  if (
    typeof requestId !== "string" ||
    !REQUEST_ID_PATTERN.test(requestId) ||
    !principal ||
    !targetId ||
    !message ||
    (status !== "waiting" &&
      status !== "approved" &&
      status !== "denied" &&
      status !== "expired") ||
    typeof rootBinding !== "string" ||
    typeof createdAt !== "number" ||
    !Number.isFinite(createdAt) ||
    typeof expiresAt !== "number" ||
    !Number.isFinite(expiresAt)
  ) {
    return null
  }
  const record: RequestRecord = {
    requestId,
    principal,
    targetId,
    message,
    status,
    rootBinding,
    createdAt,
    expiresAt,
  }
  if (typeof value.artifactId === "string" && ARTIFACT_ID_PATTERN.test(value.artifactId)) {
    record.artifactId = value.artifactId
  }
  return record
}

interface MountedFile {
  handle: FileHandle
  size: number
  name: string
  canonicalRoot: string
}

class GatewayWorkspaceService implements WorkspaceService {
  readonly #rootDir: string
  readonly #artifactsDir: string
  readonly #metaDir: string
  readonly #requestsDir: string
  readonly #uploadsDir: string
  readonly #nowFn: () => number
  readonly #getTargets: (() => readonly HomeTarget[]) | undefined
  readonly #authorizeApproval: WorkspaceApprover | undefined
  readonly #maxArtifactBytes: number
  readonly #maxOpenBytes: number
  readonly #maxChunkBytes: number
  readonly #uploadChunkMaxBytes: number
  readonly #requestTtlMs: number
  readonly #artifactTtlMs: number
  readonly #uploadTtlMs: number
  readonly #maxPendingPerPrincipal: number
  readonly #maxPendingTotal: number
  readonly #maxArtifactsPerPrincipal: number
  readonly #maxBytesPerPrincipal: number
  readonly #onRequestsChanged: (() => void) | undefined

  readonly #artifacts = new Map<string, ArtifactRecord>()
  readonly #requests = new Map<string, RequestRecord>()
  readonly #dedupe = new Map<string, string>()
  readonly #uploads = new Map<string, UploadRecord>()

  #loaded: Promise<void> | null = null
  #queue: Promise<void> = Promise.resolve()
  #timer: NodeJS.Timeout | null = null
  #closed = false

  constructor(options: WorkspaceServiceOptions) {
    if (typeof options.rootDir !== "string" || !options.rootDir.trim()) {
      throw new Error("workspace rootDir is required")
    }
    this.#rootDir = path.resolve(options.rootDir)
    this.#artifactsDir = path.join(this.#rootDir, "artifacts")
    this.#metaDir = path.join(this.#rootDir, "meta")
    this.#requestsDir = path.join(this.#rootDir, "requests")
    this.#uploadsDir = path.join(this.#rootDir, "uploads")
    this.#nowFn = options.now ?? Date.now
    this.#getTargets = options.getTargets
    this.#authorizeApproval = options.authorizeApproval
    this.#maxArtifactBytes = positiveInt(
      options.maxArtifactBytes,
      WORKSPACE_MAX_ARTIFACT_BYTES
    )
    this.#maxOpenBytes = positiveInt(options.maxOpenBytes, this.#maxArtifactBytes)
    this.#maxChunkBytes = positiveInt(
      options.maxChunkBytes,
      WORKSPACE_MAX_CHUNK_BYTES
    )
    this.#uploadChunkMaxBytes = positiveInt(
      options.uploadChunkMaxBytes,
      WORKSPACE_UPLOAD_CHUNK_MAX_BYTES
    )
    this.#requestTtlMs = positiveInt(options.requestTtlMs, WORKSPACE_REQUEST_TTL_MS)
    this.#artifactTtlMs = positiveInt(
      options.artifactTtlMs,
      WORKSPACE_ARTIFACT_TTL_MS
    )
    this.#uploadTtlMs = positiveInt(options.uploadTtlMs, WORKSPACE_UPLOAD_TTL_MS)
    this.#maxPendingPerPrincipal = positiveInt(
      options.maxPendingPerPrincipal,
      WORKSPACE_MAX_PENDING_PER_PRINCIPAL
    )
    this.#maxPendingTotal = positiveInt(
      options.maxPendingTotal,
      WORKSPACE_MAX_PENDING_TOTAL
    )
    this.#maxArtifactsPerPrincipal = positiveInt(
      options.maxArtifactsPerPrincipal,
      WORKSPACE_DEFAULT_MAX_ARTIFACTS_PER_PRINCIPAL
    )
    this.#maxBytesPerPrincipal = positiveInt(
      options.maxBytesPerPrincipal,
      WORKSPACE_DEFAULT_MAX_BYTES_PER_PRINCIPAL
    )
    this.#onRequestsChanged = options.onRequestsChanged
    if (options.sweepIntervalMs !== undefined) {
      const interval = positiveInt(options.sweepIntervalMs, 60_000)
      this.#timer = setInterval(() => {
        void this.#enqueue(() => this.#sweep()).catch(() => {})
      }, interval)
      this.#timer.unref()
    }
  }

  #now(): number {
    try {
      const value = this.#nowFn()
      return Number.isFinite(value) ? value : Date.now()
    } catch {
      return Date.now()
    }
  }

  #notifyRequests(): void {
    try {
      this.#onRequestsChanged?.()
    } catch {
      // A listener must never fail the request operation itself.
    }
  }

  #enqueue<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#closed) return Promise.reject(unavailable())
    const run = this.#queue.then(async () => {
      if (this.#closed) throw unavailable()
      await this.#ensureLoaded()
      await this.#sweep()
      return fn()
    })
    // Keep the chain alive for the next caller whatever this one does.
    this.#queue = run.then(
      () => undefined,
      () => undefined
    )
    return run.catch((error: unknown) => {
      if (error instanceof HomeToolError) throw error
      throw unavailable()
    })
  }

  async #ensureLoaded(): Promise<void> {
    if (this.#loaded) return this.#loaded
    const loading = (async () => {
      for (const dir of [
        this.#rootDir,
        this.#artifactsDir,
        this.#metaDir,
        this.#requestsDir,
        this.#uploadsDir,
      ]) {
        await mkdir(dir, { recursive: true, mode: 0o700 })
      }
      // Uploads are ephemeral staging only; any staging file found at load
      // belongs to a previous process and is discarded, never adopted.
      for (const entry of await readdir(this.#uploadsDir).catch(() => [])) {
        if (UPLOAD_ID_PATTERN.test(entry.replace(/\.part$/, ""))) {
          await rm(path.join(this.#uploadsDir, entry), { force: true }).catch(
            () => {}
          )
        }
      }
      const metaEntries = await readdir(this.#metaDir).catch(() => [] as string[])
      let loadedCount = 0
      for (const entry of metaEntries.sort()) {
        if (loadedCount >= MAX_LOADED_RECORDS) break
        if (!entry.endsWith(".json")) continue
        try {
          const parsed = parseArtifactRecord(
            JSON.parse(await readFile(path.join(this.#metaDir, entry), "utf8"))
          )
          if (parsed && !this.#artifacts.has(parsed.artifactId)) {
            this.#artifacts.set(parsed.artifactId, parsed)
            loadedCount += 1
          }
        } catch {
          // A corrupt metadata file is skipped, never trusted.
        }
      }
      const requestEntries = await readdir(this.#requestsDir).catch(
        () => [] as string[]
      )
      for (const entry of requestEntries.sort()) {
        if (loadedCount >= MAX_LOADED_RECORDS) break
        if (!entry.endsWith(".json")) continue
        try {
          const parsed = parseRequestRecord(
            JSON.parse(
              await readFile(path.join(this.#requestsDir, entry), "utf8")
            )
          )
          if (parsed && !this.#requests.has(parsed.requestId)) {
            this.#requests.set(parsed.requestId, parsed)
            loadedCount += 1
          }
        } catch {
          // Skip corrupt request metadata.
        }
      }
      // Rebuild the de-duplication index: while waiting, and approved
      // requests (so a repeat pick returns the artifact, not a new request).
      const ordered = [...this.#requests.values()].sort(
        (a, b) => a.createdAt - b.createdAt
      )
      for (const record of ordered) {
        if (record.status === "waiting" || record.status === "approved") {
          this.#dedupe.set(
            this.#dedupeKey(record.principal, record.targetId, record.message),
            record.requestId
          )
        }
      }
    })()
    this.#loaded = loading.catch((error: unknown) => {
      this.#loaded = null
      throw error
    })
    return this.#loaded
  }

  async #sweep(): Promise<void> {
    const now = this.#now()
    let requestsChanged = false
    for (const [id, record] of [...this.#artifacts]) {
      if (record.expiresAt <= now) {
        this.#artifacts.delete(id)
        await rm(path.join(this.#metaDir, `${id}.json`), { force: true }).catch(
          () => {}
        )
        if (record.kind === "stored") {
          await rm(path.join(this.#artifactsDir, `${id}.bin`), {
            force: true,
          }).catch(() => {})
        }
      }
    }
    for (const [id, record] of [...this.#uploads]) {
      if (record.expiresAt <= now) {
        this.#uploads.delete(id)
        await rm(path.join(this.#uploadsDir, `${id}.part`), {
          force: true,
        }).catch(() => {})
      }
    }
    for (const [id, record] of [...this.#requests]) {
      if (record.expiresAt <= now) {
        this.#requests.delete(id)
        if (record.status === "waiting") requestsChanged = true
        const key = this.#dedupeKey(record.principal, record.targetId, record.message)
        if (this.#dedupe.get(key) === id) this.#dedupe.delete(key)
        await rm(path.join(this.#requestsDir, `${id}.json`), {
          force: true,
        }).catch(() => {})
      } else if (record.status === "waiting") {
        // Waiting requests past their own expiry were handled above via
        // expiresAt; nothing else to do here.
      }
    }
    if (requestsChanged) this.#notifyRequests()
  }

  #dedupeKey(principal: string, targetId: string, message: string): string {
    return JSON.stringify([principal, targetId, message])
  }

  async #writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
    const tmp = `${filePath}.${randomUUID()}.tmp`
    await writeFile(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600 })
    await rename(tmp, filePath)
  }

  async #saveArtifact(record: ArtifactRecord): Promise<void> {
    await this.#writeJsonAtomic(
      path.join(this.#metaDir, `${record.artifactId}.json`),
      record
    )
  }

  async #saveRequest(record: RequestRecord): Promise<void> {
    await this.#writeJsonAtomic(
      path.join(this.#requestsDir, `${record.requestId}.json`),
      record
    )
  }

  #liveWorkspaceTarget(
    targetId: string
  ): Extract<HomeTarget, { kind: "workspace" }> | undefined {
    if (!this.#getTargets) return undefined
    let targets: readonly HomeTarget[]
    try {
      targets = this.#getTargets()
    } catch {
      return undefined
    }
    return targets.find(
      (t): t is Extract<HomeTarget, { kind: "workspace" }> =>
        t.id === targetId && t.kind === "workspace"
    )
  }

  #scopedTarget(
    allowed: readonly HomeTarget[],
    targetId: unknown
  ): Extract<HomeTarget, { kind: "workspace" }> {
    const id = cleanTargetId(targetId)
    if (!id) throw targetUnavailable()
    const snapshot = allowed.find(
      (t): t is Extract<HomeTarget, { kind: "workspace" }> =>
        t.id === id && t.kind === "workspace"
    )
    if (!snapshot) throw targetUnavailable()
    if (this.#getTargets) {
      // Revalidate against the live configuration: a target that was
      // removed or rebound since the caller's snapshot is not usable.
      const live = this.#liveWorkspaceTarget(id)
      if (!live) throw targetUnavailable()
      return live
    }
    return snapshot
  }

  #assertArtifactCapacity(
    principal: string,
    incomingBytes: number,
    excludeArtifactId?: string
  ): void {
    let count = 0
    let storedBytes = 0
    for (const record of this.#artifacts.values()) {
      if (record.principal !== principal) continue
      if (excludeArtifactId && record.artifactId === excludeArtifactId) continue
      count += 1
      if (record.kind === "stored") storedBytes += record.size
    }
    if (
      count >= this.#maxArtifactsPerPrincipal ||
      storedBytes + incomingBytes > this.#maxBytesPerPrincipal
    ) {
      throw new HomeToolError("too_large", "That workspace is full.")
    }
  }

  forPrincipal(
    principal: string,
    targets: readonly HomeTarget[]
  ): ScopedWorkspaceAccess {
    const clean = cleanPrincipal(principal)
    if (!clean) throw unavailable()
    const allowed = [...(targets ?? [])]
    const service = this
    return {
      async pick(targetId: string, message: string) {
        return service.#enqueue(async () => {
          const target = service.#scopedTarget(allowed, targetId)
          const text = cleanMessage(message)
          if (!text) {
            throw new HomeToolError(
              "invalid",
              "message must be between 1 and 300 characters."
            )
          }
          return service.#pickLocked(clean, target, text)
        })
      },
      async publish(targetId: string, name: string, bytes: Uint8Array) {
        return service.#enqueue(async () => {
          const target = service.#scopedTarget(allowed, targetId)
          return service.#publishLocked(clean, target.id, name, bytes)
        })
      },
      async open(targetId: string, file: string, maxBytes: number) {
        return service.#enqueue(async () => {
          const target = service.#scopedTarget(allowed, targetId)
          return service.#openLocked(clean, target, file, maxBytes)
        })
      },
      async readChunk(
        targetId: string,
        artifactId: string,
        offset: number,
        maxBytes: number
      ) {
        return service.#enqueue(async () => {
          const target = service.#scopedTarget(allowed, targetId)
          return service.#readChunkLocked(
            clean,
            target.id,
            artifactId,
            offset,
            maxBytes
          )
        })
      },
    }
  }

  async #pickLocked(
    principal: string,
    target: Extract<HomeTarget, { kind: "workspace" }>,
    message: string
  ): Promise<WorkspaceArtifact | { requestId: string; status: "waiting" }> {
    const now = this.#now()
    const key = this.#dedupeKey(principal, target.id, message)
    const existingId = this.#dedupe.get(key)
    if (existingId) {
      const existing = this.#requests.get(existingId)
      if (existing && existing.status === "waiting" && existing.expiresAt > now) {
        return { requestId: existing.requestId, status: "waiting" }
      }
      if (existing && existing.status === "approved" && existing.artifactId) {
        const record = this.#artifacts.get(existing.artifactId)
        if (record && record.expiresAt > now) {
          try {
            return await this.#publicArtifactView(record)
          } catch {
            // The approved file vanished (mounted file removed): fall
            // through and open a fresh request instead of claiming an
            // artifact that can no longer be read.
          }
        }
        this.#requests.delete(existing.requestId)
        if (this.#dedupe.get(key) === existing.requestId) {
          this.#dedupe.delete(key)
        }
        await rm(path.join(this.#requestsDir, `${existing.requestId}.json`), {
          force: true,
        }).catch(() => {})
      }
    }

    let waitingForPrincipal = 0
    let waitingTotal = 0
    for (const record of this.#requests.values()) {
      if (record.status !== "waiting") continue
      waitingTotal += 1
      if (record.principal === principal) waitingForPrincipal += 1
    }
    if (
      waitingForPrincipal >= this.#maxPendingPerPrincipal ||
      waitingTotal >= this.#maxPendingTotal
    ) {
      throw new HomeToolError(
        "too_large",
        "Too many pending workspace requests. Ask the owner to clear some first."
      )
    }

    const record: RequestRecord = {
      requestId: `req_${randomUUID()}`,
      principal,
      targetId: target.id,
      message,
      status: "waiting",
      rootBinding: typeof target.root === "string" ? target.root : "",
      createdAt: now,
      expiresAt: now + this.#requestTtlMs,
    }
    this.#requests.set(record.requestId, record)
    this.#dedupe.set(key, record.requestId)
    try {
      await this.#saveRequest(record)
    } catch {
      this.#requests.delete(record.requestId)
      this.#dedupe.delete(key)
      throw unavailable()
    }
    this.#notifyRequests()
    return { requestId: record.requestId, status: "waiting" }
  }

  async #publishLocked(
    principal: string,
    targetId: string,
    name: unknown,
    bytes: unknown
  ): Promise<WorkspaceArtifact> {
    const cleanNameValue = cleanName(name)
    if (!cleanNameValue) {
      throw new HomeToolError("invalid", "name must be a plain file name.")
    }
    if (!(bytes instanceof Uint8Array)) {
      throw new HomeToolError("invalid", "bytes must be provided.")
    }
    if (bytes.byteLength > this.#maxArtifactBytes) {
      throw new HomeToolError("too_large", "That file is too large.")
    }
    this.#assertArtifactCapacity(principal, bytes.byteLength)
    const now = this.#now()
    const artifactId = `art_${randomUUID()}`
    const staging = path.join(this.#uploadsDir, `upl_${randomUUID()}.part`)
    const destination = path.join(this.#artifactsDir, `${artifactId}.bin`)
    try {
      await writeFile(staging, bytes, { mode: 0o600 })
      await rename(staging, destination)
    } catch {
      await rm(staging, { force: true }).catch(() => {})
      await rm(destination, { force: true }).catch(() => {})
      throw unavailable()
    }
    const record: ArtifactRecord = {
      artifactId,
      kind: "stored",
      principal,
      targetId,
      name: cleanNameValue,
      size: bytes.byteLength,
      createdAt: now,
      expiresAt: now + this.#artifactTtlMs,
    }
    try {
      this.#artifacts.set(artifactId, record)
      await this.#saveArtifact(record)
    } catch {
      this.#artifacts.delete(artifactId)
      await rm(destination, { force: true }).catch(() => {})
      throw unavailable()
    }
    return { artifactId, name: record.name, size: record.size }
  }

  #ownedArtifact(
    principal: string,
    targetId: string,
    artifactId: unknown
  ): ArtifactRecord {
    if (typeof artifactId !== "string" || !ARTIFACT_ID_PATTERN.test(artifactId.trim())) {
      throw artifactUnavailable()
    }
    const record = this.#artifacts.get(artifactId.trim())
    if (
      !record ||
      record.principal !== principal ||
      record.targetId !== targetId ||
      record.expiresAt <= this.#now()
    ) {
      // One generic answer for missing, expired and other callers' artifacts.
      throw artifactUnavailable()
    }
    return record
  }

  async #openMounted(
    root: string,
    relativePath: string,
    expectedCanonicalRoot?: string
  ): Promise<MountedFile> {
    let canonicalRoot: string
    try {
      canonicalRoot = await realpath(root)
      const rootStat = await stat(canonicalRoot)
      if (!rootStat.isDirectory()) throw new Error("not a directory")
    } catch {
      throw artifactUnavailable()
    }
    if (expectedCanonicalRoot && canonicalRoot !== expectedCanonicalRoot) {
      throw artifactUnavailable()
    }
    const segments = relativePath.split("/")
    const absolute = path.join(canonicalRoot, ...segments)
    const relative = path.relative(canonicalRoot, absolute)
    if (
      relative.startsWith(`..${path.sep}`) ||
      relative === ".." ||
      path.isAbsolute(relative)
    ) {
      throw artifactUnavailable()
    }
    // Walk every component below the canonical root: no symlinks anywhere.
    let current = canonicalRoot
    let expectedDev = -1
    let expectedIno = -1
    for (let index = 0; index < segments.length; index += 1) {
      current = path.join(current, segments[index])
      let entry
      try {
        entry = await lstat(current)
      } catch {
        throw artifactUnavailable()
      }
      if (entry.isSymbolicLink()) throw artifactUnavailable()
      if (index < segments.length - 1) {
        if (!entry.isDirectory()) throw artifactUnavailable()
      } else {
        if (!entry.isFile()) throw artifactUnavailable()
        expectedDev = entry.dev
        expectedIno = entry.ino
      }
    }
    let handle: FileHandle
    try {
      handle = await open(
        absolute,
        fsConstants.O_RDONLY |
          (fsConstants.O_NONBLOCK ?? 0) |
          (fsConstants.O_NOFOLLOW ?? 0)
      )
    } catch {
      throw artifactUnavailable()
    }
    try {
      const handleStat = await handle.stat()
      if (
        !handleStat.isFile() ||
        handleStat.dev !== expectedDev ||
        handleStat.ino !== expectedIno
      ) {
        throw artifactUnavailable()
      }
      if (process.platform === "linux") {
        const descriptorPath = await readlink(
          `/proc/self/fd/${handle.fd}`
        ).catch(() => null)
        if (descriptorPath !== absolute) throw artifactUnavailable()
      }
      return {
        handle,
        size: handleStat.size,
        name: segments[segments.length - 1],
        canonicalRoot,
      }
    } catch (error) {
      await handle.close().catch(() => {})
      throw error instanceof HomeToolError ? error : artifactUnavailable()
    }
  }

  async #readSlice(
    handle: FileHandle,
    size: number,
    offset: number,
    maxBytes: number
  ): Promise<Buffer> {
    const toRead = Math.max(0, Math.min(maxBytes, size - offset))
    const buffer = Buffer.alloc(toRead)
    let read = 0
    while (read < toRead) {
      const { bytesRead } = await handle.read(
        buffer,
        read,
        toRead - read,
        offset + read
      )
      if (bytesRead === 0) break
      read += bytesRead
    }
    return buffer.subarray(0, read)
  }

  /** Read a slice of an artifact record. Returns the current size too. */
  async #readArtifactSlice(
    record: ArtifactRecord,
    offset: number,
    maxBytes: number
  ): Promise<{ name: string; size: number; bytes: Buffer }> {
    if (record.kind === "stored") {
      const filePath = path.join(this.#artifactsDir, `${record.artifactId}.bin`)
      let handle: FileHandle
      try {
        handle = await open(
          filePath,
          fsConstants.O_RDONLY |
            (fsConstants.O_NONBLOCK ?? 0) |
            (fsConstants.O_NOFOLLOW ?? 0)
        )
      } catch {
        throw artifactUnavailable()
      }
      try {
        const handleStat = await handle.stat()
        if (!handleStat.isFile() || handleStat.size !== record.size) {
          throw artifactUnavailable()
        }
        const bytes = await this.#readSlice(
          handle,
          handleStat.size,
          offset,
          maxBytes
        )
        return { name: record.name, size: handleStat.size, bytes }
      } finally {
        await handle.close().catch(() => {})
      }
    }
    const target = this.#liveWorkspaceTarget(record.targetId)
    if (!target || typeof target.root !== "string" || !record.relativePath) {
      throw artifactUnavailable()
    }
    const mounted = await this.#openMounted(
      target.root,
      record.relativePath,
      record.canonicalRoot
    )
    try {
      const bytes = await this.#readSlice(
        mounted.handle,
        mounted.size,
        offset,
        maxBytes
      )
      return { name: mounted.name, size: mounted.size, bytes }
    } finally {
      await mounted.handle.close().catch(() => {})
    }
  }

  async #publicArtifactView(record: ArtifactRecord): Promise<WorkspaceArtifact> {
    if (record.kind === "stored") {
      return { artifactId: record.artifactId, name: record.name, size: record.size }
    }
    const slice = await this.#readArtifactSlice(record, 0, 1)
    return { artifactId: record.artifactId, name: slice.name, size: slice.size }
  }

  #validateMaxBytes(value: unknown, cap: number, label: string): number {
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < 1 ||
      value > cap
    ) {
      throw new HomeToolError(
        "invalid",
        `${label} must be between 1 and ${cap} bytes.`
      )
    }
    return value
  }

  async #openLocked(
    principal: string,
    target: Extract<HomeTarget, { kind: "workspace" }>,
    file: unknown,
    maxBytes: unknown
  ): Promise<{ name: string; bytes: Buffer }> {
    const requested = this.#validateMaxBytes(
      maxBytes,
      this.#maxOpenBytes,
      "maxBytes"
    )
    if (typeof file !== "string" || !file.trim()) {
      throw new HomeToolError(
        "invalid",
        "file must be an artifact id or a relative path under the workspace root."
      )
    }
    const trimmed = file.trim()
    if (ARTIFACT_ID_PATTERN.test(trimmed)) {
      const record = this.#ownedArtifact(principal, target.id, trimmed)
      const slice = await this.#readArtifactSlice(record, 0, requested)
      return { name: slice.name, bytes: slice.bytes }
    }
    if (trimmed.startsWith("art_")) {
      // Artifact-shaped but not a real id: never fall through to a path.
      throw artifactUnavailable()
    }
    const relativePath = cleanRelativePath(trimmed)
    if (!relativePath || typeof target.root !== "string") {
      throw new HomeToolError(
        "invalid",
        "file must be an artifact id or a relative path under the workspace root."
      )
    }
    const mounted = await this.#openMounted(target.root, relativePath)
    try {
      const bytes = await this.#readSlice(
        mounted.handle,
        mounted.size,
        0,
        requested
      )
      return { name: mounted.name, bytes }
    } finally {
      await mounted.handle.close().catch(() => {})
    }
  }

  async #readChunkLocked(
    principal: string,
    targetId: string,
    artifactId: unknown,
    offset: unknown,
    maxBytes: unknown
  ): Promise<WorkspaceChunk> {
    if (
      typeof offset !== "number" ||
      !Number.isSafeInteger(offset) ||
      offset < 0
    ) {
      throw new HomeToolError("invalid", "offset must be a non-negative integer.")
    }
    const requested = this.#validateMaxBytes(
      maxBytes,
      this.#maxChunkBytes,
      "maxBytes"
    )
    const record = this.#ownedArtifact(principal, targetId, artifactId)
    // For mounted artifacts the size is only known once opened; read one
    // byte past the requested slice bounds via the slice helper's own
    // size reporting by first checking against the opened size.
    const slice = await this.#readArtifactSlice(record, offset, requested)
    if (offset > slice.size) {
      throw new HomeToolError(
        "invalid",
        "offset is beyond the end of the artifact."
      )
    }
    return {
      name: slice.name,
      size: slice.size,
      offset,
      bytes: slice.bytes,
      nextOffset: offset + slice.bytes.byteLength,
    }
  }

  listRequests(): Promise<PendingWorkspaceRequest[]> {
    return this.#enqueue(async () => {
      const now = this.#now()
      return [...this.#requests.values()]
        .filter((r) => r.status === "waiting" && r.expiresAt > now)
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((r) => ({
          requestId: r.requestId,
          targetId: r.targetId,
          message: r.message,
          principal: r.principal,
          createdAt: r.createdAt,
          expiresAt: r.expiresAt,
          status: "waiting" as const,
        }))
    })
  }

  approveRequest(
    requestId: string,
    decision: { artifactId?: string; relativePath?: string },
    approverPrincipal: string
  ) {
    return this.#enqueue(async () => {
      const approver = cleanPrincipal(approverPrincipal)
      if (!approver || !approver.startsWith("session:")) {
        throw unavailable("That workspace request is not available.")
      }
      if (typeof requestId !== "string" || !REQUEST_ID_PATTERN.test(requestId.trim())) {
        throw unavailable("That workspace request is not available.")
      }
      const record = this.#requests.get(requestId.trim())
      if (!record || record.expiresAt <= this.#now()) {
        throw unavailable("That workspace request is not available.")
      }
      if (record.status !== "waiting") {
        throw new HomeToolError(
          "invalid",
          "That workspace request has already been decided."
        )
      }

      // Live recheck before anything is consumed: the workspace target must
      // still exist with the root it had when the request was created, and
      // the approver callback (current key grant / revocation state, wired
      // by the app) must still allow this principal to use this target. A
      // request whose access was revoked or rebound meanwhile is denied,
      // not left approvable.
      let denied = false
      if (this.#getTargets) {
        const live = this.#liveWorkspaceTarget(record.targetId)
        const liveRoot =
          live && typeof live.root === "string" ? live.root : ""
        if (!live || liveRoot !== record.rootBinding) denied = true
      }
      if (!denied && this.#authorizeApproval) {
        try {
          const allowed = await this.#authorizeApproval({
            requestId: record.requestId,
            principal: record.principal,
            targetId: record.targetId,
            message: record.message,
            rootBinding: record.rootBinding,
          })
          if (!allowed) denied = true
        } catch {
          denied = true
        }
      }
      if (denied) {
        record.status = "denied"
        const key = this.#dedupeKey(record.principal, record.targetId, record.message)
        if (this.#dedupe.get(key) === record.requestId) this.#dedupe.delete(key)
        await this.#saveRequest(record).catch(() => {})
        this.#notifyRequests()
        throw new WorkspaceApprovalDeniedError()
      }

      const decisionArtifactId =
        typeof decision?.artifactId === "string"
          ? decision.artifactId.trim()
          : ""
      const decisionPath =
        typeof decision?.relativePath === "string"
          ? decision.relativePath.trim()
          : ""
      const hasArtifact = decisionArtifactId !== ""
      const hasPath = decisionPath !== ""
      if (hasArtifact === hasPath) {
        throw new HomeToolError(
          "invalid",
          "Choose exactly one of an uploaded file or a relative path to approve."
        )
      }

      const now = this.#now()
      let artifact: ArtifactRecord
      if (hasArtifact) {
        const candidateId = decisionArtifactId
        const candidate = this.#artifacts.get(candidateId)
        if (
          !candidate ||
          candidate.expiresAt <= now ||
          !ARTIFACT_ID_PATTERN.test(candidateId)
        ) {
          throw artifactUnavailable()
        }
        const eligible =
          (candidate.principal === approver &&
            candidate.kind === "stored") ||
          (candidate.principal === record.principal &&
            candidate.targetId === record.targetId)
        if (!eligible) throw artifactUnavailable()
        this.#assertArtifactCapacity(record.principal, 0, candidate.artifactId)
        candidate.principal = record.principal
        candidate.targetId = record.targetId
        candidate.expiresAt = now + this.#artifactTtlMs
        artifact = candidate
        try {
          await this.#saveArtifact(artifact)
        } catch {
          throw unavailable()
        }
      } else {
        const relativePath = cleanRelativePath(decisionPath)
        const live = this.#liveWorkspaceTarget(record.targetId)
        if (!relativePath || !live || typeof live.root !== "string") {
          throw new HomeToolError(
            "invalid",
            "relativePath must be a relative path under the workspace root."
          )
        }
        const mounted = await this.#openMounted(live.root, relativePath)
        const size = mounted.size
        const name = mounted.name
        const canonicalRoot = mounted.canonicalRoot
        await mounted.handle.close().catch(() => {})
        this.#assertArtifactCapacity(record.principal, 0)
        artifact = {
          artifactId: `art_${randomUUID()}`,
          kind: "path",
          principal: record.principal,
          targetId: record.targetId,
          name,
          size,
          createdAt: now,
          expiresAt: now + this.#artifactTtlMs,
          relativePath,
          rootBinding: typeof live.root === "string" ? live.root : "",
          canonicalRoot,
        }
        try {
          this.#artifacts.set(artifact.artifactId, artifact)
          await this.#saveArtifact(artifact)
        } catch {
          this.#artifacts.delete(artifact.artifactId)
          throw unavailable()
        }
      }

      const view = artifact.kind === "stored"
        ? { artifactId: artifact.artifactId, name: artifact.name, size: artifact.size }
        : await this.#publicArtifactView(artifact)
      record.status = "approved"
      record.artifactId = artifact.artifactId
      try {
        await this.#saveRequest(record)
      } catch {
        throw unavailable()
      }
      this.#notifyRequests()
      return {
        requestId: record.requestId,
        status: "approved" as const,
        targetId: record.targetId,
        artifactId: view.artifactId,
        name: view.name,
        size: view.size,
      }
    })
  }

  denyRequest(requestId: string, approverPrincipal: string) {
    return this.#enqueue(async () => {
      const approver = cleanPrincipal(approverPrincipal)
      if (!approver || !approver.startsWith("session:")) {
        throw unavailable("That workspace request is not available.")
      }
      if (typeof requestId !== "string" || !REQUEST_ID_PATTERN.test(requestId.trim())) {
        throw unavailable("That workspace request is not available.")
      }
      const record = this.#requests.get(requestId.trim())
      if (!record || record.expiresAt <= this.#now()) {
        throw unavailable("That workspace request is not available.")
      }
      if (record.status !== "waiting") {
        throw new HomeToolError(
          "invalid",
          "That workspace request has already been decided."
        )
      }
      record.status = "denied"
      const key = this.#dedupeKey(record.principal, record.targetId, record.message)
      if (this.#dedupe.get(key) === record.requestId) this.#dedupe.delete(key)
      try {
        await this.#saveRequest(record)
      } catch {
        throw unavailable()
      }
      this.#notifyRequests()
      return {
        requestId: record.requestId,
        status: "denied" as const,
        targetId: record.targetId,
      }
    })
  }

  createUpload(
    ownerPrincipal: string,
    input: { requestId?: string; targetId?: string } = {}
  ) {
    return this.#enqueue(async () => {
      const owner = cleanPrincipal(ownerPrincipal)
      if (!owner) throw unavailable("That upload is not available.")
      const now = this.#now()
      let targetId: string
      let requestId: string | undefined
      if (input.requestId !== undefined) {
        if (!REQUEST_ID_PATTERN.test(String(input.requestId).trim())) {
          throw unavailable("That workspace request is not available.")
        }
        const record = this.#requests.get(String(input.requestId).trim())
        if (!record || record.status !== "waiting" || record.expiresAt <= now) {
          throw unavailable("That workspace request is not available.")
        }
        if (
          input.targetId !== undefined &&
          cleanTargetId(input.targetId) !== record.targetId
        ) {
          throw new HomeToolError("invalid", "targetId does not match the request.")
        }
        targetId = record.targetId
        requestId = record.requestId
      } else {
        const id = cleanTargetId(input.targetId)
        if (!id) {
          throw new HomeToolError("invalid", "targetId is required.")
        }
        if (!this.#liveWorkspaceTarget(id)) {
          // Without a live target resolver, a standalone upload cannot be
          // bound safely; the app always provides one.
          if (this.#getTargets) throw targetUnavailable()
          targetId = id
        } else {
          targetId = id
        }
      }
      let ownerUploads = 0
      for (const upload of this.#uploads.values()) {
        if (upload.ownerPrincipal === owner) ownerUploads += 1
      }
      if (
        this.#uploads.size >= MAX_UPLOADS_TOTAL ||
        ownerUploads >= MAX_UPLOADS_PER_OWNER
      ) {
        throw new HomeToolError("too_large", "Too many uploads are in progress.")
      }
      const uploadId = `upl_${randomUUID()}`
      const record: UploadRecord = {
        uploadId,
        ownerPrincipal: owner,
        ...(requestId ? { requestId } : {}),
        targetId,
        size: 0,
        createdAt: now,
        expiresAt: now + this.#uploadTtlMs,
      }
      try {
        await writeFile(path.join(this.#uploadsDir, `${uploadId}.part`), "", {
          mode: 0o600,
        })
      } catch {
        throw unavailable()
      }
      this.#uploads.set(uploadId, record)
      return {
        uploadId,
        chunkMaxBytes: this.#uploadChunkMaxBytes,
        maxBytes: this.#maxArtifactBytes,
        expiresAt: record.expiresAt,
      }
    })
  }

  appendUploadChunk(
    uploadId: string,
    ownerPrincipal: string,
    offset: number,
    bytes: Uint8Array
  ) {
    return this.#enqueue(async () => {
      const record = this.#ownedUpload(uploadId, ownerPrincipal)
      if (
        typeof offset !== "number" ||
        !Number.isSafeInteger(offset) ||
        offset < 0
      ) {
        throw new HomeToolError("invalid", "offset must be a non-negative integer.")
      }
      if (offset !== record.size) {
        throw new HomeToolError(
          "invalid",
          "Upload chunks must arrive in order at the current offset."
        )
      }
      if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
        throw new HomeToolError("invalid", "Upload chunk must not be empty.")
      }
      if (bytes.byteLength > this.#uploadChunkMaxBytes) {
        throw new HomeToolError(
          "too_large",
          `Upload chunks are limited to ${this.#uploadChunkMaxBytes} bytes.`
        )
      }
      if (record.size + bytes.byteLength > this.#maxArtifactBytes) {
        this.#uploads.delete(record.uploadId)
        await rm(path.join(this.#uploadsDir, `${record.uploadId}.part`), {
          force: true,
        }).catch(() => {})
        throw new HomeToolError("too_large", "That file is too large.")
      }
      try {
        const handle = await open(
          path.join(this.#uploadsDir, `${record.uploadId}.part`),
          "a"
        )
        try {
          await handle.write(Buffer.from(bytes))
        } finally {
          await handle.close().catch(() => {})
        }
      } catch {
        throw unavailable()
      }
      record.size += bytes.byteLength
      return {
        uploadId: record.uploadId,
        offset: record.size,
        size: record.size,
      }
    })
  }

  completeUpload(uploadId: string, ownerPrincipal: string, name: string) {
    return this.#enqueue(async () => {
      const record = this.#ownedUpload(uploadId, ownerPrincipal)
      const cleanNameValue = cleanName(name)
      if (!cleanNameValue) {
        throw new HomeToolError("invalid", "name must be a plain file name.")
      }
      // The artifact stays owned by the uploading principal until an
      // approval transfers it to the requesting principal, so a bound
      // upload is not readable by the requester before the owner approves.
      const principal = record.ownerPrincipal
      const targetId = record.targetId
      if (!targetId) {
        throw unavailable("That upload is not available.")
      }
      this.#assertArtifactCapacity(principal, record.size)
      const artifactId = `art_${randomUUID()}`
      const staging = path.join(this.#uploadsDir, `${record.uploadId}.part`)
      const destination = path.join(this.#artifactsDir, `${artifactId}.bin`)
      try {
        await rename(staging, destination)
      } catch {
        throw unavailable()
      }
      const now = this.#now()
      const artifact: ArtifactRecord = {
        artifactId,
        kind: "stored",
        principal,
        targetId,
        name: cleanNameValue,
        size: record.size,
        createdAt: now,
        expiresAt: now + this.#artifactTtlMs,
      }
      try {
        this.#artifacts.set(artifactId, artifact)
        await this.#saveArtifact(artifact)
      } catch {
        this.#artifacts.delete(artifactId)
        await rm(destination, { force: true }).catch(() => {})
        throw unavailable()
      }
      this.#uploads.delete(record.uploadId)
      return {
        artifactId,
        name: artifact.name,
        size: artifact.size,
      }
    })
  }

  abortUpload(uploadId: string, ownerPrincipal: string) {
    return this.#enqueue(async () => {
      const record = this.#ownedUpload(uploadId, ownerPrincipal)
      this.#uploads.delete(record.uploadId)
      await rm(path.join(this.#uploadsDir, `${record.uploadId}.part`), {
        force: true,
      }).catch(() => {})
    })
  }

  #ownedUpload(uploadId: unknown, ownerPrincipal: unknown): UploadRecord {
    const owner = cleanPrincipal(ownerPrincipal)
    if (
      !owner ||
      typeof uploadId !== "string" ||
      !UPLOAD_ID_PATTERN.test(uploadId.trim())
    ) {
      throw unavailable("That upload is not available.")
    }
    const record = this.#uploads.get(uploadId.trim())
    if (
      !record ||
      record.ownerPrincipal !== owner ||
      record.expiresAt <= this.#now()
    ) {
      throw unavailable("That upload is not available.")
    }
    return record
  }

  async close(): Promise<void> {
    this.#closed = true
    if (this.#timer) {
      clearInterval(this.#timer)
      this.#timer = null
    }
    await this.#queue.catch(() => {})
  }
}

export function createWorkspaceService(
  options: WorkspaceServiceOptions
): WorkspaceService {
  return new GatewayWorkspaceService(options)
}

/** Current workspace target root binding for a target id, or "" when none. */
export function workspaceTargetRoot(
  targets: readonly HomeTarget[],
  targetId: string
): string {
  const target = targets.find(
    (t): t is Extract<HomeTarget, { kind: "workspace" }> =>
      t.id === targetId && t.kind === "workspace"
  )
  return target && typeof target.root === "string" ? target.root : ""
}
