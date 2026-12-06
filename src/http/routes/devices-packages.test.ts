import { afterEach, describe, expect, it, vi } from "vitest"
import type { ExecResult } from "../../types.ts"
import { parsePackageList } from "./devices.ts"
import { startTestGateway, type TestGateway } from "./test-gateway.ts"

let gateway: TestGateway | undefined

afterEach(async () => {
  vi.restoreAllMocks()
  await gateway?.close()
  gateway = undefined
})

function result(overrides: Partial<ExecResult>): ExecResult {
  return { code: 0, stdout: "", stderr: "", timedOut: false, ...overrides }
}

describe("Android installed apps", () => {
  it("parses pm list output and caps duplicates", () => {
    expect(
      parsePackageList("package:com.b\npackage:com.a\ncom.a\nnot a package\n")
    ).toEqual(["com.a", "com.b"])
  })

  it("lists third-party apps for a paired phone", async () => {
    gateway = await startTestGateway({
      devices: {
        adb: [
          { id: "dev_1", name: "Phone", host: "192.168.1.2", port: 5555, serial: "192.168.1.2:5555", allowPackages: [], createdAt: 1 },
          { id: "dev_2", name: "Unpaired", host: "192.168.1.3", port: 5555, allowPackages: [], createdAt: 1 },
        ],
        homeAssistant: null,
      },
    })
    const gw = gateway
    const exec = vi.fn(async () =>
      result({ stdout: "package:com.example.two\npackage:com.example.one\n" })
    )
    gw.app.ctx.exec = exec

    const listed = await gw.call("/api/devices/adb/dev_1/packages")
    expect(listed.status).toBe(200)
    expect(listed.json).toEqual({
      packages: [{ package: "com.example.one" }, { package: "com.example.two" }],
      total: 2,
      truncated: false,
    })
    expect(exec).toHaveBeenCalledWith(
      "adb",
      ["-s", "192.168.1.2:5555", "shell", "pm", "list", "packages", "-3"],
      { timeoutMs: 20_000 }
    )

    expect((await gw.call("/api/devices/adb/dev_missing/packages")).status).toBe(404)
    const unpaired = await gw.call("/api/devices/adb/dev_2/packages")
    expect(unpaired.status).toBe(409)
    expect(unpaired.json.error).toContain("Connect this phone")

    gw.app.ctx.exec = async () =>
      result({ code: 1, stderr: "error: device offline", stdout: "" })
    const failed = await gw.call("/api/devices/adb/dev_1/packages")
    expect(failed.status).toBe(502)
    expect(failed.json.error).toContain("adb could not list apps")
  })
})
