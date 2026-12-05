import { newId, randomToken, sha256 } from "../crypto.ts"
import { HomeToolError, homeImage, HOME_IMAGE_MAX_BYTES } from "../home/contract.ts"
import type { StoreApi } from "../types.ts"
import {
  DESKTOP_FRAME_ID, LABELED_CONTROL_ROLES, UNLABELED_CONTROL_ROLES, desktopReadOnly, exact,
  type DesktopCommand, type DesktopDevice, type DesktopToolName, type ShareMode,
} from "./contract.ts"

const PAIR_TTL_MS = 5 * 60_000
const SHARE_TTL_MS = 5 * 60_000
const HEARTBEAT_MS = 5_000
const COMMAND_TTL_MS = 5_000
const DELIVERY_TTL_MS = 1_500
const MAX_DEVICES = 50
const PAIR_PREFIX = "ofo_desktop_pair_"
const DEVICE_PREFIX = "ofo_desktop_device_"
const SECRET = /^[A-Za-z0-9_-]{43}$/

type AccessCheck = (request: {
  deviceId: string
  keyId: string
  tool: DesktopToolName
  targetId?: string
}) => boolean

interface Work {
  id: string
  tool: DesktopToolName
  targetId: string
  command: DesktopCommand
  deadline: number
  delivered: boolean
  finish(error: HomeToolError | null, result?: object): void
}

interface Lease {
  id: string
  keyId: string
  mode: ShareMode
  deadline: number
  lastSeen: number
  work?: Work
}

function unavailable(message = "Start a temporary desktop share locally for this key."): HomeToolError {
  return new HomeToolError("unavailable", message)
}

function validDimension(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 4096
}

/** The companion emits bounded baseline JPEG; check its frame before forwarding it to an MCP decoder. */
function matchesJpegFrame(bytes: Buffer, width: number, height: number): boolean {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 ||
    bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) return false
  for (let offset = 2; offset + 4 <= bytes.length;) {
    if (bytes[offset] !== 0xff) return false
    const marker = bytes[offset + 1]
    const length = bytes.readUInt16BE(offset + 2)
    if (length < 2 || offset + 2 + length > bytes.length) return false
    if (marker === 0xc0) {
      return length >= 8 && bytes[offset + 4] === 8 &&
        bytes.readUInt16BE(offset + 5) === height && bytes.readUInt16BE(offset + 7) === width
    }
    // Application data, quantization tables, Huffman tables, comments, restart interval.
    if ((marker < 0xe0 || marker > 0xef) && ![0xdb, 0xc4, 0xfe, 0xdd].includes(marker)) return false
    offset += 2 + length
  }
  return false
}

function parseResult(command: DesktopCommand, value: unknown): object {
  if (exact(value, ["error"]) && typeof value.error === "string") {
    switch (value.error) {
      case "stale_frame":
        throw unavailable("Take a new snapshot before using the pointer.")
      case "session_unavailable":
        throw unavailable("The workstation ended the desktop share.")
      case "unsupported_input":
        throw new HomeToolError("unsupported", "The workstation cannot send that input.")
      case "controls_unsupported":
        if (command.action === "read_controls") {
          throw new HomeToolError("unsupported", "Native accessibility is unavailable on this workstation.")
        }
        break
      case "controls_not_shared":
        if (command.action === "read_controls") {
          throw unavailable("Locally approve one window and keep that window active to read its controls.")
        }
        break
      case "controls_timeout":
        if (command.action === "read_controls") {
          throw new HomeToolError("timeout", "The active window did not return its controls in time.")
        }
        break
    }
  }
  if (command.action === "read_controls") return parseControls(value)
  if (command.action !== "snapshot") {
    if (exact(value, ["applied"]) && value.applied === true) return { applied: true }
    throw unavailable("The workstation did not confirm the action.")
  }
  if (!exact(value, ["frameId", "width", "height", "data"]) ||
    typeof value.frameId !== "string" || !DESKTOP_FRAME_ID.test(value.frameId) ||
    !validDimension(value.width) || !validDimension(value.height) ||
    typeof value.data !== "string" || value.data.length > Math.ceil(HOME_IMAGE_MAX_BYTES / 3) * 4) {
    throw unavailable("The workstation returned an invalid screenshot.")
  }
  const bytes = Buffer.from(value.data, "base64")
  if (bytes.toString("base64") !== value.data || !matchesJpegFrame(bytes, value.width, value.height)) {
    throw unavailable("The screenshot encoding or dimensions are invalid.")
  }
  const image = homeImage(bytes, Date.now())
  return { frameId: value.frameId, width: value.width, height: value.height, image }
}

function parseControls(value: unknown): object {
  if (!exact(value, ["windowId", "application", "controls", "truncated"]) ||
    typeof value.windowId !== "string" || !DESKTOP_FRAME_ID.test(value.windowId) ||
    typeof value.application !== "string" || !/^[A-Za-z0-9_. -]{1,80}$/.test(value.application) ||
    !Array.isArray(value.controls) || value.controls.length > 36 || typeof value.truncated !== "boolean") {
    throw unavailable("The workstation returned an invalid controls snapshot.")
  }
  const ids = new Set<string>()
  for (const control of value.controls) {
    const labeled = exact(control, ["id", "role", "label"]) &&
      LABELED_CONTROL_ROLES.some((role) => role === control.role) &&
      typeof control.label === "string" && [...control.label].length <= 96 && !/\p{C}/u.test(control.label)
    const unlabeled = exact(control, ["id", "role"]) &&
      UNLABELED_CONTROL_ROLES.some((role) => role === control.role)
    if ((!labeled && !unlabeled) || typeof control.id !== "string" ||
      !/^[0-9a-f]{24}$/.test(control.id) || ids.has(control.id)) {
      throw unavailable("The workstation returned an invalid control.")
    }
    ids.add(control.id)
  }
  return value
}

export class DesktopService {
  #leases = new Map<string, Lease>()
  private readonly store: StoreApi
  private readonly allowed: AccessCheck
  private readonly elapsed: () => number

  constructor(
    store: StoreApi,
    allowed: AccessCheck,
    elapsed: () => number = () => performance.now(),
  ) {
    this.store = store
    this.allowed = allowed
    this.elapsed = elapsed
  }

  issue(name: string): { deviceId: string; pairCode: string; expiresAt: number } | null {
    const now = Date.now()
    const current = this.store.read("desktopDevices").filter(
      (device) => device.pairUntil === undefined || device.pairUntil > now,
    )
    if (current.length >= MAX_DEVICES) return null
    const id = newId("desk")
    const pairCode = PAIR_PREFIX + randomToken()
    const expiresAt = now + PAIR_TTL_MS
    this.store.mutate((state) => {
      state.desktopDevices = [...current, {
        id, name, credentialHash: sha256(pairCode), pairUntil: expiresAt,
      }]
    })
    return { deviceId: id, pairCode, expiresAt }
  }

  authenticate(token: string | null, pairing: boolean): string | null {
    const prefix = pairing ? PAIR_PREFIX : DEVICE_PREFIX
    if (!token?.startsWith(prefix) || !SECRET.test(token.slice(prefix.length))) return null
    const digest = sha256(token)
    const device = this.store.read("desktopDevices").find((device) =>
      device.credentialHash === digest && (pairing
        ? device.pairUntil !== undefined && device.pairUntil > Date.now()
        : device.pairUntil === undefined),
    )
    return device?.id ?? null
  }

  enroll(deviceId: string): { deviceId: string; name: string; token: string } | null {
    const device = this.store.read("desktopDevices").find((device) => device.id === deviceId)
    if (!device?.pairUntil || device.pairUntil <= Date.now()) return null
    const token = DEVICE_PREFIX + randomToken()
    this.store.mutate((state) => {
      state.desktopDevices = state.desktopDevices.map((entry): DesktopDevice => entry.id === deviceId
        ? { id: device.id, name: device.name, credentialHash: sha256(token) }
        : entry)
    })
    return { deviceId, name: device.name, token }
  }

  list() {
    return this.store.read("desktopDevices").filter(
      (device) => device.pairUntil === undefined || device.pairUntil > Date.now(),
    ).map(({ id, name, pairUntil }) => {
      const lease = this.#live(id)
      return { id, name, paired: pairUntil === undefined, share: lease ? { mode: lease.mode, keyId: lease.keyId } : null }
    })
  }

  revoke(deviceId: string): boolean {
    if (!this.store.read("desktopDevices").some((device) => device.id === deviceId)) return false
    this.store.mutate((state) => {
      state.desktopDevices = state.desktopDevices.filter((device) => device.id !== deviceId)
    })
    this.release(deviceId)
    return true
  }

  start(deviceId: string, keyId: string, mode: ShareMode): string | null {
    if (!this.#canShare(deviceId, keyId, mode)) return null
    this.release(deviceId)
    const now = this.elapsed()
    const id = randomToken(18)
    this.#leases.set(deviceId, { id, keyId, mode, deadline: now + SHARE_TTL_MS, lastSeen: now })
    return id
  }

  #canShare(deviceId: string, keyId: string, mode: ShareMode): boolean {
    return this.allowed({ deviceId, keyId, tool: "desktop_snapshot" }) ||
      (mode === "view" && this.allowed({ deviceId, keyId, tool: "desktop_read_controls" }))
  }

  #live(deviceId: string): Lease | undefined {
    const lease = this.#leases.get(deviceId)
    if (!lease) return
    const now = this.elapsed()
    if (now >= lease.deadline || now - lease.lastSeen >= HEARTBEAT_MS ||
      !this.#canShare(deviceId, lease.keyId, lease.mode)) {
      this.release(deviceId)
      return
    }
    return lease
  }

  release(deviceId: string, leaseId?: string): void {
    const lease = this.#leases.get(deviceId)
    if (!lease || (leaseId !== undefined && lease.id !== leaseId)) return
    this.#leases.delete(deviceId)
    lease.work?.finish(unavailable("The workstation share ended."))
  }

  poll(deviceId: string, leaseId: string) {
    const lease = this.#live(deviceId)
    if (!lease || lease.id !== leaseId) return null
    lease.lastSeen = this.elapsed()
    const work = lease.work
    if (!work || work.delivered) return {}
    if (this.elapsed() >= work.deadline) {
      this.release(deviceId)
      return null
    }
    if (!this.allowed({ deviceId, keyId: lease.keyId, tool: work.tool, targetId: work.targetId })) {
      work.finish(unavailable("The desktop target is no longer shared with this key."))
      return {}
    }
    const executeWithinMs = Math.floor(Math.min(work.deadline - this.elapsed(), DELIVERY_TTL_MS))
    if (executeWithinMs <= 0) return null
    work.delivered = true
    return { id: work.id, command: work.command, executeWithinMs }
  }

  report(deviceId: string, leaseId: string, id: string, result: unknown): boolean {
    const lease = this.#live(deviceId)
    const work = lease?.work
    if (!lease || lease.id !== leaseId || !work?.delivered || work.id !== id) return false
    if (this.elapsed() >= work.deadline) {
      this.release(deviceId)
      return false
    }
    if (!this.allowed({ deviceId, keyId: lease.keyId, tool: work.tool, targetId: work.targetId })) {
      work.finish(unavailable("The desktop target is no longer shared with this key."))
      return false
    }
    try {
      work.finish(null, parseResult(work.command, result))
    } catch (error) {
      work.finish(error instanceof HomeToolError ? error : unavailable())
    }
    return true
  }

  async request(
    deviceId: string, keyId: string, tool: DesktopToolName, targetId: string, command: DesktopCommand,
  ): Promise<object> {
    const lease = this.#live(deviceId)
    if (!lease || lease.keyId !== keyId) throw unavailable()
    if (!desktopReadOnly(command.action) && lease.mode !== "control") {
      throw unavailable("The workstation is sharing in view-only mode.")
    }
    if (!this.allowed({ deviceId, keyId, tool, targetId })) throw unavailable()
    if (lease.work) throw unavailable("Wait for the current desktop action to finish.")
    return new Promise((resolve, reject) => {
      const deadline = Math.min(lease.deadline, this.elapsed() + COMMAND_TTL_MS)
      const timeout = setTimeout(() => {
        // A missing response leaves input outcome uncertain. End the share
        // so later calls cannot proceed on an assumed screen state.
        this.release(deviceId, lease.id)
      }, deadline - this.elapsed())
      lease.work = {
        id: randomToken(18),
        tool,
        targetId,
        command,
        deadline,
        delivered: false,
        finish(error, result) {
          clearTimeout(timeout)
          delete lease.work
          if (error) reject(error)
          else resolve({ targetId, ...result })
        },
      }
    })
  }

  close(): void {
    for (const deviceId of this.#leases.keys()) this.release(deviceId)
  }
}
