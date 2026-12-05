import type { DeviceAccess } from "../types.ts"
import { execFileBytes } from "../exec.ts"
import { adbNeedsReconnect } from "../devices.ts"
import { HOME_IMAGE_MAX_BYTES, HomeToolError } from "./contract.ts"
import type { HomeAssistantAdapter } from "./contract.ts"

const SOURCE_IMAGE_LIMIT = 8 * 1024 * 1024
const PNG = Buffer.from("89504e470d0a1a0a", "hex")
const JPEG = Buffer.from("ffd8ff", "hex")

async function fitImage(bytes: Buffer): Promise<Buffer> {
  if (!bytes.subarray(0, 8).equals(PNG) && !bytes.subarray(0, 3).equals(JPEG)) {
    throw new HomeToolError("unavailable", "The device did not return a PNG or JPEG.")
  }
  if (bytes.length <= HOME_IMAGE_MAX_BYTES) return bytes
  for (const size of [960, 640]) {
    const result = await execFileBytes("ffmpeg", [
      "-nostdin", "-v", "error", "-threads", "1", "-max_pixels", "20000000", "-i", "pipe:0",
      "-vf", `scale=${size}:${size}:force_original_aspect_ratio=decrease`,
      "-frames:v", "1", "-threads", "1", "-q:v", "9",
      "-c:v", "mjpeg", "-f", "image2pipe", "pipe:1",
    ], { input: bytes, maxBytes: HOME_IMAGE_MAX_BYTES + 1, timeoutMs: 3000 })
    if (result.timedOut) throw new HomeToolError("timeout", "Image resizing timed out.")
    if (result.code === 127) {
      throw new HomeToolError("too_large", "Install ffmpeg on the gateway to resize this image.")
    }
    if (result.code !== 0) throw new HomeToolError("unavailable", "The image could not be decoded.")
    if (result.stdout.length <= HOME_IMAGE_MAX_BYTES) return result.stdout
  }
  throw new HomeToolError("too_large", "The resized image is still above the 160 KiB limit.")
}

/** Read binary output without letting the upstream response choose the memory limit. */
async function readLimited(response: Response, maxBytes: number): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0)
  if (Number(response.headers.get("content-length")) > maxBytes) {
    await response.body.cancel().catch(() => {})
    throw new HomeToolError("too_large", "The device response is too large.")
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    while (true) {
      const item = await reader.read()
      if (item.done) return Buffer.concat(chunks, bytes)
      bytes += item.value.byteLength
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new HomeToolError("too_large", "The device response is too large.")
      }
      chunks.push(item.value)
    }
  } catch (error) {
    if (error instanceof HomeToolError) throw error
    throw new HomeToolError("unavailable", "The device interrupted its response.")
  } finally {
    reader.releaseLock()
  }
}

export function createHomeAssistantAdapter(devices: DeviceAccess, fetcher: typeof fetch): HomeAssistantAdapter {
  async function request(path: string, data?: Record<string, unknown>): Promise<Response> {
    const config = devices.homeAssistant()
    if (!config) throw new HomeToolError("unavailable", "Home Assistant is not configured.")
    let response: Response
    try {
      response = await fetcher(`${config.url.replace(/\/+$/, "")}${path}`, {
        method: data === undefined ? "GET" : "POST",
        headers: {
          authorization: `Bearer ${config.token}`,
          "cache-control": "no-cache, no-store",
          ...(data === undefined ? {} : { "content-type": "application/json" }),
        },
        body: data === undefined ? undefined : JSON.stringify(data),
        redirect: "error",
        signal: AbortSignal.timeout(6000),
      })
    } catch (error) {
      if (error instanceof Error && error.name === "TimeoutError") {
        throw new HomeToolError("timeout", "Home Assistant did not respond before the deadline.")
      }
      throw new HomeToolError("offline", "Could not reach Home Assistant.")
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      const code = response.status >= 500 ? "offline" : "unavailable"
      throw new HomeToolError(code, `Home Assistant did not accept the request (HTTP ${response.status}).`)
    }
    return response
  }

  return {
    async state(entityId) {
      const response = await request(`/api/states/${encodeURIComponent(entityId)}`)
      const bytes = await readLimited(response, 128 * 1024)
      try {
        const value = JSON.parse(bytes.toString("utf8"))
        if (typeof value?.state !== "string") throw new Error("Invalid state")
        const attributes = value.attributes
        return {
          state: value.state.slice(0, 200),
          attributes: attributes && typeof attributes === "object" && !Array.isArray(attributes) ? attributes : {},
          lastUpdated: typeof value.last_updated === "string" ? value.last_updated.slice(0, 48) : null,
        }
      } catch {
        throw new HomeToolError("unavailable", "Home Assistant returned an invalid state.")
      }
    },
    async service(domain, service, data) {
      const response = await request(`/api/services/${encodeURIComponent(domain)}/${encodeURIComponent(service)}`, data)
      await response.body?.cancel().catch(() => {})
    },
    async snapshot(entityId) {
      const response = await request(`/api/camera_proxy/${encodeURIComponent(entityId)}`)
      return fitImage(await readLimited(response, SOURCE_IMAGE_LIMIT))
    },
  }
}

export async function captureAndroid(devices: DeviceAccess, deviceId: string): Promise<Uint8Array> {
  const device = devices.adbDevices().find((entry) => entry.id === deviceId)
  if (!device?.serial) throw new HomeToolError("unavailable", "The Android target is no longer paired.")
  const args = ["-s", device.serial, "exec-out", "screencap", "-p"]
  const options = {
    maxBytes: SOURCE_IMAGE_LIMIT,
    timeoutMs: 6000,
  }
  let result = await execFileBytes("adb", args, options)
  const wireless = `${device.host}:${device.port}`
  if (result.code !== 127 && !result.timedOut &&
    device.serial === wireless && adbNeedsReconnect(result.stderr)) {
    await execFileBytes("adb", ["connect", wireless], { timeoutMs: 6000, maxBytes: 4096 })
    result = await execFileBytes("adb", args, options)
  }
  if (result.timedOut) throw new HomeToolError("timeout", "The Android screenshot timed out.")
  if (result.code === 127) throw new HomeToolError("unavailable", "ADB is not installed on the gateway.")
  if (result.code !== 0) throw new HomeToolError("offline", "The paired Android device did not return a screenshot.")
  if (result.stdout.length >= SOURCE_IMAGE_LIMIT) {
    throw new HomeToolError("too_large", "The Android device returned an image above the capture limit.")
  }
  return fitImage(result.stdout)
}
