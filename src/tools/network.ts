import { createSocket } from "node:dgram"
import { lookup } from "node:dns/promises"
import { connect, isIP } from "node:net"
import type { ToolDefinition } from "../types.ts"
import {
  ToolInputError,
  num,
  numberProperty,
  schema,
  str,
  stringProperty,
} from "./validate.ts"

export const MAC_ADDRESS_PATTERN = /^([0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}$/

const DEFAULT_PORT = 443
const DEFAULT_TIMEOUT_MS = 5000
const MAX_TIMEOUT_MS = 15000
const WAKE_PORT = 9
const DEFAULT_BROADCAST = "255.255.255.255"

/** Trim and validate a single host name or IP literal for `network_probe`. */
export function assertHost(value: string): string {
  if (typeof value !== "string") {
    throw new ToolInputError("host must be a string")
  }
  const host = value.trim()
  if (host.length < 1 || host.length > 253) {
    throw new ToolInputError("host must be between 1 and 253 characters")
  }
  if (/\s/.test(host) || host.includes("/")) {
    throw new ToolInputError('host must not contain whitespace or "/"')
  }
  return host
}

/** Trim and validate a MAC address such as `AA:BB:CC:DD:EE:FF`. */
export function assertMacAddress(value: string): string {
  if (typeof value !== "string") {
    throw new ToolInputError("mac must be a string")
  }
  const mac = value.trim()
  if (!MAC_ADDRESS_PATTERN.test(mac)) {
    throw new ToolInputError(
      "mac must look like AA:BB:CC:DD:EE:FF (colons or hyphens)"
    )
  }
  return mac
}

/** Trim and validate an IPv4 broadcast address. */
export function assertBroadcastAddress(value: string): string {
  if (typeof value !== "string") {
    throw new ToolInputError("broadcast must be a string")
  }
  const broadcast = value.trim()
  if (isIP(broadcast) !== 4) {
    throw new ToolInputError("broadcast must be an IPv4 address")
  }
  return broadcast
}

/**
 * Build the 102-byte Wake-on-LAN magic packet for a MAC address: six 0xff
 * bytes followed by the six MAC bytes repeated sixteen times.
 */
export function buildMagicPacket(value: string): Buffer {
  const mac = assertMacAddress(value)
  const macBytes = mac.split(/[:-]/).map((part) => parseInt(part, 16))
  const packet = Buffer.alloc(102)
  packet.fill(0xff, 0, 6)
  for (let repeat = 0; repeat < 16; repeat += 1) {
    for (let index = 0; index < macBytes.length; index += 1) {
      packet[6 + repeat * 6 + index] = macBytes[index]
    }
  }
  return packet
}

interface TcpOutcome {
  reachable: boolean
  refused: boolean
  error?: string
}

function probeTcp(
  address: string,
  port: number,
  timeoutMs: number
): Promise<TcpOutcome> {
  return new Promise<TcpOutcome>((resolve) => {
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const socket = connect({ host: address, port })
    const finish = (outcome: TcpOutcome) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      socket.destroy()
      resolve(outcome)
    }
    timer = setTimeout(() => {
      finish({
        reachable: false,
        refused: false,
        error: `Timed out after ${timeoutMs}ms connecting to ${address}:${port}`,
      })
    }, timeoutMs)
    socket.once("connect", () => {
      finish({ reachable: true, refused: false })
    })
    socket.once("error", (error: Error & { code?: string }) => {
      finish({
        reachable: false,
        refused: error.code === "ECONNREFUSED",
        error: error.message,
      })
    })
  })
}

async function sendMagicPacket(
  packet: Buffer,
  broadcast: string
): Promise<void> {
  const socket = createSocket("udp4")
  try {
    // SO_BROADCAST is only settable on a bound socket. Without it the kernel
    // refuses every send to a broadcast address with EACCES. The plain
    // `255.255.255.255` default and directed broadcasts both need it.
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject)
      socket.bind(0, () => {
        socket.off("error", reject)
        resolve()
      })
    })
    socket.setBroadcast(true)
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject)
      socket.send(packet, 0, packet.length, WAKE_PORT, broadcast, (error) => {
        if (error) reject(error)
        else resolve()
      })
    })
  } finally {
    try {
      socket.close()
    } catch {
      // The socket may never have bound if sending failed early.
    }
  }
}

export const tools: ToolDefinition[] = [
  {
    name: "network_probe",
    title: "Check a network address",
    description:
      "Check whether a host and TCP port answer on this network, resolving " +
      "the host with DNS first. Use it for printer, router or NAS " +
      'reachability, for example host "printer.local" on port 9100. It ' +
      "opens a single TCP connection to one host and port; it does not " +
      "ping, scan ranges of addresses or ports, or test UDP. Report " +
      "reachable=false with the error instead of guessing why.",
    effect: "read",
    tags: ["system", "network"],
    inputSchema: schema(
      {
        host: stringProperty(
          "Hostname or IP address to probe, e.g. printer.local or 192.168.1.20",
          { minLength: 1, maxLength: 253 }
        ),
        port: numberProperty("TCP port to connect to (default 443)", {
          minimum: 1,
          maximum: 65535,
        }),
        timeoutMs: numberProperty(
          "Connect timeout in milliseconds (default 5000, maximum 15000)",
          { minimum: 1, maximum: MAX_TIMEOUT_MS }
        ),
      },
      ["host"]
    ),
    async run(ctx, input) {
      const host = assertHost(str(input, "host", { min: 1, max: 253 }))
      const port = num(input, "port", {
        fallback: DEFAULT_PORT,
        integer: true,
        min: 1,
        max: 65535,
      })
      const timeoutMs = Math.min(
        MAX_TIMEOUT_MS,
        num(input, "timeoutMs", {
          fallback: DEFAULT_TIMEOUT_MS,
          integer: true,
          min: 1,
        })
      )
      const readNow = () =>
        typeof ctx?.now === "function" ? ctx.now() : Date.now()
      const startedAt = readNow()

      let address: string
      try {
        address = (await lookup(host)).address
      } catch (error) {
        return {
          host,
          address: null,
          port,
          reachable: false,
          refused: false,
          latencyMs: Math.max(0, readNow() - startedAt),
          error: error instanceof Error ? error.message : String(error),
        }
      }

      const outcome = await probeTcp(address, port, timeoutMs)
      return {
        host,
        address,
        port,
        reachable: outcome.reachable,
        refused: outcome.refused,
        latencyMs: Math.max(0, readNow() - startedAt),
        ...(outcome.error ? { error: outcome.error } : {}),
      }
    },
  },
  {
    name: "network_wake_on_lan",
    title: "Wake a sleeping computer",
    description:
      "Send a Wake-on-LAN magic packet to a MAC address on this network so " +
      "a sleeping machine powers on. Use it only when the user asks to wake " +
      "a named machine. This is a write tool: it changes real device state " +
      "(the target machine may start up). It sends one UDP packet to the " +
      "broadcast address on port 9; it cannot confirm that the machine " +
      "actually woke, and it does not shut machines down.",
    effect: "write",
    tags: ["system", "network"],
    inputSchema: schema(
      {
        mac: stringProperty(
          "MAC address of the machine to wake, e.g. AA:BB:CC:DD:EE:FF",
          { pattern: MAC_ADDRESS_PATTERN.source }
        ),
        broadcast: stringProperty(
          `IPv4 broadcast address to send to (default "${DEFAULT_BROADCAST}")`
        ),
      },
      ["mac"]
    ),
    async run(_ctx, input) {
      const mac = assertMacAddress(str(input, "mac", { min: 1, max: 64 }))
      const broadcast = assertBroadcastAddress(
        str(input, "broadcast", { fallback: DEFAULT_BROADCAST })
      )
      await sendMagicPacket(buildMagicPacket(mac), broadcast)
      return { sent: true, mac, broadcast }
    },
  },
]
