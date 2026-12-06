import { describe, expect, it } from "vitest"
import { parseSettingsPatch } from "./admin.ts"
import { ToolRegistry } from "../../tools/registry.ts"
import type { Caller, GatewaySettings, ToolDefinition } from "../../types.ts"

const knownTools = ["system_info", "network_wake_on_lan"]

function settings(overrides: Partial<GatewaySettings> = {}): GatewaySettings {
  return {
    bind: "0.0.0.0",
    port: 7420,
    tunnelEnabled: false,
    tunnelPort: 7421,
    tunnelRoute: "ofi-ofo",
    publicUrl: "",
    tools: {},
    logLevel: "info",
    onboarding: { dismissed: false },
    ...overrides,
  }
}

function tool(name: string, effect: ToolDefinition["effect"]): ToolDefinition {
  return {
    name,
    title: name,
    description: name,
    effect,
    tags: [],
    inputSchema: { type: "object" },
    run: async () => null,
  }
}

const readTool = tool("system_info", "read")
const writeTool = tool("network_wake_on_lan", "write")

const sessionCaller: Caller = {
  kind: "session",
  sessionId: "session_1",
  role: "admin",
  label: "dashboard",
}

function keyCaller(
  overrides: Partial<Extract<Caller, { kind: "key" }>> = {}
): Caller {
  return {
    kind: "key",
    keyId: "key_1",
    name: "Desktop assistant",
    role: "operator",
    tools: "*",
    label: "Desktop assistant",
    ...overrides,
  }
}

describe("parseSettingsPatch", () => {
  it("accepts a valid partial patch and ignores other keys", () => {
    const result = parseSettingsPatch(
      { logLevel: "debug", auditInputs: true, somethingElse: "ignored" },
      knownTools
    )
    expect(result).toEqual({
      patch: { logLevel: "debug" },
      restartRequired: true,
    })
  })

  it("accepts localhost and IPv4/IPv6 bind addresses", () => {
    for (const bind of ["localhost", "0.0.0.0", "::", "::1", "127.0.0.1"]) {
      expect(parseSettingsPatch({ bind }, knownTools)).toEqual({
        patch: { bind },
        restartRequired: true,
      })
    }
  })

  it("rejects invalid bind addresses", () => {
    for (const bind of ["", "not-an-ip", "999.1.1.1", "example.com", 42]) {
      const result = parseSettingsPatch({ bind }, knownTools)
      expect(result).toHaveProperty("error")
    }
    const long = parseSettingsPatch({ bind: "a".repeat(101) }, knownTools)
    expect(long).toHaveProperty("error")
  })

  it("validates ports as integers in range", () => {
    expect(parseSettingsPatch({ port: 7420 }, knownTools)).toMatchObject({
      patch: { port: 7420 },
      restartRequired: true,
    })
    expect(parseSettingsPatch({ tunnelPort: 1024 }, knownTools)).toMatchObject({
      patch: { tunnelPort: 1024 },
      restartRequired: true,
    })
    expect(parseSettingsPatch({ port: 65535 }, knownTools)).toHaveProperty(
      "patch"
    )
    for (const port of [1023, 65536, 7420.5, "7420"]) {
      expect(parseSettingsPatch({ port }, knownTools)).toHaveProperty("error")
      expect(
        parseSettingsPatch({ tunnelPort: port }, knownTools)
      ).toHaveProperty("error")
    }
  })

  it("validates tunnelRoute, booleans and logLevel", () => {
    for (const tunnelRoute of ["a", "ofi-ofo", "a1", "a-b"]) {
      expect(parseSettingsPatch({ tunnelRoute }, knownTools)).toHaveProperty(
        "patch"
      )
    }
    for (const tunnelRoute of ["-abc", "Abc", "a-", "a_b", "a b"]) {
      expect(parseSettingsPatch({ tunnelRoute }, knownTools)).toHaveProperty(
        "error"
      )
    }
    expect(
      parseSettingsPatch({ tunnelEnabled: "yes" }, knownTools)
    ).toHaveProperty("error")
    expect(parseSettingsPatch({ logLevel: "verbose" }, knownTools)).toEqual({
      error: expect.any(String),
    })
    expect(parseSettingsPatch({ logLevel: "warn" }, knownTools)).toEqual({
      patch: { logLevel: "warn" },
      restartRequired: true,
    })
  })

  it("validates publicUrl as empty or an http(s) URL up to 500 chars", () => {
    expect(parseSettingsPatch({ publicUrl: "" }, knownTools)).toEqual({
      patch: { publicUrl: "" },
      restartRequired: false,
    })
    expect(
      parseSettingsPatch(
        { publicUrl: "https://gateway.example.com" },
        knownTools
      )
    ).toHaveProperty("patch")
    for (const publicUrl of [
      "ftp://example.com",
      "example.com",
      `https://example.com/${"a".repeat(500)}`,
    ]) {
      expect(parseSettingsPatch({ publicUrl }, knownTools)).toHaveProperty(
        "error"
      )
    }
  })

  it("validates the tools map against known tool names", () => {
    expect(
      parseSettingsPatch({ tools: { system_info: false } }, knownTools)
    ).toEqual({
      patch: { tools: { system_info: false } },
      restartRequired: false,
    })
    expect(
      parseSettingsPatch({ tools: { nope: true } }, knownTools)
    ).toHaveProperty("error")
    expect(
      parseSettingsPatch({ tools: { system_info: "yes" } }, knownTools)
    ).toHaveProperty("error")
    expect(
      parseSettingsPatch({ tools: ["system_info"] }, knownTools)
    ).toHaveProperty("error")
  })

  it("rejects a non-object body", () => {
    for (const body of [null, [], "settings", 42, undefined]) {
      expect(parseSettingsPatch(body, knownTools)).toHaveProperty("error")
    }
  })

  it("compares restart keys against current settings when given", () => {
    const current = settings()
    expect(parseSettingsPatch({ port: 7420 }, knownTools, current)).toEqual({
      patch: { port: 7420 },
      restartRequired: false,
    })
    expect(parseSettingsPatch({ port: 8000 }, knownTools, current)).toEqual({
      patch: { port: 8000 },
      restartRequired: true,
    })
    expect(
      parseSettingsPatch({ bind: "0.0.0.0" }, knownTools, current)
    ).toMatchObject({ restartRequired: false })
    expect(
      parseSettingsPatch({ logLevel: "debug" }, knownTools, current)
    ).toMatchObject({ restartRequired: true })
    expect(
      parseSettingsPatch({ logLevel: "info" }, knownTools, current)
    ).toMatchObject({ restartRequired: false })
  })
})

function toolVisible(caller: Caller, tool: ToolDefinition, settings: GatewaySettings): boolean {
  return new ToolRegistry([tool]).availableTo(caller, settings).includes(tool)
}

describe("tool visibility", () => {
  it("lets sessions see every enabled tool", () => {
    expect(toolVisible(sessionCaller, readTool, settings())).toBe(true)
    expect(toolVisible(sessionCaller, writeTool, settings())).toBe(true)
  })

  it("hides tools turned off in settings from everyone", () => {
    const disabled = settings({ tools: { system_info: false } })
    expect(toolVisible(sessionCaller, readTool, disabled)).toBe(false)
    expect(toolVisible(keyCaller(), readTool, disabled)).toBe(false)
  })

  it("lets operator keys with * see enabled read and write tools", () => {
    expect(toolVisible(keyCaller(), readTool, settings())).toBe(true)
    expect(toolVisible(keyCaller(), writeTool, settings())).toBe(true)
  })

  it("limits keys with a tool list to those tools", () => {
    const caller = keyCaller({ tools: ["system_info"] })
    expect(toolVisible(caller, readTool, settings())).toBe(true)
    expect(toolVisible(caller, writeTool, settings())).toBe(false)
  })

  it("limits viewer keys to read tools even if listed", () => {
    const star = keyCaller({ role: "viewer" })
    expect(toolVisible(star, readTool, settings())).toBe(true)
    expect(toolVisible(star, writeTool, settings())).toBe(false)
    const listed = keyCaller({
      role: "viewer",
      tools: ["system_info", "network_wake_on_lan"],
    })
    expect(toolVisible(listed, readTool, settings())).toBe(true)
    expect(toolVisible(listed, writeTool, settings())).toBe(false)
  })

  it("hides everything from anonymous callers", () => {
    const anonymous: Caller = { kind: "anonymous", label: "anonymous" }
    expect(toolVisible(anonymous, readTool, settings())).toBe(false)
    expect(toolVisible(anonymous, writeTool, settings())).toBe(false)
  })
})
