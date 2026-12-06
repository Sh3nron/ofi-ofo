import { createServer } from "node:net"
import { describe, expect, it } from "vitest"
import type { ToolContext } from "../types.ts"
import { ToolInputError } from "./validate.ts"
import {
  assertBroadcastAddress,
  assertHost,
  assertMacAddress,
  buildMagicPacket,
  tools,
} from "./network.ts"

function probeTool() {
  const tool = tools.find((candidate) => candidate.name === "network_probe")
  if (!tool) throw new Error("network_probe is not registered")
  return tool
}

function wakeTool() {
  const tool = tools.find(
    (candidate) => candidate.name === "network_wake_on_lan"
  )
  if (!tool) throw new Error("network_wake_on_lan is not registered")
  return tool
}

const ctx = {} as ToolContext

describe("assertHost", () => {
  it("accepts hostnames and IP addresses, trimmed", () => {
    expect(assertHost("printer.local")).toBe("printer.local")
    expect(assertHost("  192.168.1.20  ")).toBe("192.168.1.20")
    expect(assertHost("a".repeat(253))).toHaveLength(253)
  })

  it("rejects empty, over-long, spaced and slashed hosts", () => {
    expect(() => assertHost("")).toThrow(ToolInputError)
    expect(() => assertHost("   ")).toThrow(ToolInputError)
    expect(() => assertHost("a".repeat(254))).toThrow(ToolInputError)
    expect(() => assertHost("my host")).toThrow(ToolInputError)
    expect(() => assertHost("host/path")).toThrow(ToolInputError)
    expect(() => assertHost("host\tname")).toThrow(ToolInputError)
  })
})

describe("assertMacAddress and buildMagicPacket", () => {
  it("accepts colon and hyphen MAC addresses in either case", () => {
    expect(assertMacAddress("AA:BB:CC:DD:EE:FF")).toBe("AA:BB:CC:DD:EE:FF")
    expect(assertMacAddress("aa-bb-cc-dd-ee-ff")).toBe("aa-bb-cc-dd-ee-ff")
    expect(assertMacAddress("  00:11:22:33:44:55  ")).toBe("00:11:22:33:44:55")
  })

  it("rejects malformed MAC addresses", () => {
    expect(() => assertMacAddress("00:11:22:33:44")).toThrow(ToolInputError)
    expect(() => assertMacAddress("GG:11:22:33:44:55")).toThrow(ToolInputError)
    expect(() => assertMacAddress("0011.2233.4455")).toThrow(ToolInputError)
    expect(() => assertMacAddress("001122334455")).toThrow(ToolInputError)
    expect(() => assertMacAddress("")).toThrow(ToolInputError)
  })

  it("builds a 102-byte magic packet", () => {
    const packet = buildMagicPacket("01:02:03:04:05:06")
    expect(packet).toHaveLength(102)
    expect([...packet.subarray(0, 6)]).toEqual([
      0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
    ])
    const mac = [0x01, 0x02, 0x03, 0x04, 0x05, 0x06]
    for (let repeat = 0; repeat < 16; repeat += 1) {
      const start = 6 + repeat * 6
      expect([...packet.subarray(start, start + 6)]).toEqual(mac)
    }
    expect(() => buildMagicPacket("not-a-mac")).toThrow(ToolInputError)
  })
})

describe("assertBroadcastAddress", () => {
  it("accepts IPv4 broadcast addresses", () => {
    expect(assertBroadcastAddress("255.255.255.255")).toBe("255.255.255.255")
    expect(assertBroadcastAddress("192.168.1.255")).toBe("192.168.1.255")
  })

  it("rejects non-IPv4 values", () => {
    expect(() => assertBroadcastAddress("999.1.1.1")).toThrow(ToolInputError)
    expect(() => assertBroadcastAddress("printer.local")).toThrow(
      ToolInputError
    )
    expect(() => assertBroadcastAddress("::1")).toThrow(ToolInputError)
  })
})

describe("network_probe tool", () => {
  it("rejects invalid hosts and ports before probing", async () => {
    await expect(probeTool().run(ctx, { host: "bad host" })).rejects.toThrow(
      ToolInputError
    )
    await expect(
      probeTool().run(ctx, { host: "192.0.2.1", port: 0 })
    ).rejects.toThrow(ToolInputError)
    await expect(
      probeTool().run(ctx, { host: "192.0.2.1", port: 70000 })
    ).rejects.toThrow(ToolInputError)
    await expect(
      probeTool().run(ctx, { host: "127.0.0.1", timeoutMs: 0 })
    ).rejects.toThrow(ToolInputError)
  })

  it("clamps timeoutMs above the maximum instead of waiting for it", async () => {
    const result = (await probeTool().run(ctx, {
      host: "127.0.0.1",
      port: 1,
      timeoutMs: 999999,
    })) as { reachable: boolean; refused: boolean }
    expect(result.reachable).toBe(false)
    expect(result.refused).toBe(true)
  })

  it("reports a listening port reachable and a closed one refused", async () => {
    const server = createServer()
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve)
    })
    const address = server.address()
    if (!address || typeof address === "string") {
      throw new Error("test server did not bind a TCP port")
    }
    const port = address.port
    try {
      const reachable = (await probeTool().run(ctx, {
        host: "127.0.0.1",
        port,
        timeoutMs: 2000,
      })) as {
        host: string
        address: string
        port: number
        reachable: boolean
        refused: boolean
        latencyMs: number
      }
      expect(reachable.host).toBe("127.0.0.1")
      expect(reachable.address).toBe("127.0.0.1")
      expect(reachable.port).toBe(port)
      expect(reachable.reachable).toBe(true)
      expect(reachable.refused).toBe(false)
      expect(reachable.latencyMs).toBeGreaterThanOrEqual(0)
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    }

    const refused = (await probeTool().run(ctx, {
      host: "127.0.0.1",
      port,
      timeoutMs: 2000,
    })) as {
      reachable: boolean
      refused: boolean
      error?: string
    }
    expect(refused.reachable).toBe(false)
    expect(refused.refused).toBe(true)
    expect(refused.error).toContain("ECONNREFUSED")
  })
})

describe("network_wake_on_lan tool", () => {
  it("is a write tool that validates the MAC before sending", async () => {
    const tool = wakeTool()
    expect(tool.effect).toBe("write")
    expect(tool.tags).toEqual(["system", "network"])
    await expect(tool.run(ctx, { mac: "not-a-mac" })).rejects.toThrow(
      ToolInputError
    )
    await expect(
      tool.run(ctx, { mac: "AA:BB:CC:DD:EE:FF", broadcast: "nope" })
    ).rejects.toThrow(ToolInputError)
  })

  it("sends to a broadcast address", async () => {
    // The kernel refuses a broadcast send with EACCES unless SO_BROADCAST was
    // set on an already-bound UDP socket. The loopback broadcast address
    // keeps the test off the real LAN.
    await expect(
      wakeTool().run(ctx, {
        mac: "02:00:00:00:00:01",
        broadcast: "127.255.255.255",
      })
    ).resolves.toMatchObject({ sent: true })
  })
})
