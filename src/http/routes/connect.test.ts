import { afterEach, describe, expect, it } from "vitest"
import { lanMcpUrl } from "./connect.ts"
import { startTestGateway, type TestGateway } from "./test-gateway.ts"

let gateway: TestGateway | undefined

afterEach(async () => {
  await gateway?.close()
  gateway = undefined
})

describe("connect info", () => {
  it("builds a LAN URL from the bind address", () => {
    expect(lanMcpUrl({ bind: "127.0.0.1", port: 7420 })).toBe(
      "http://127.0.0.1:7420/mcp"
    )
    expect(lanMcpUrl({ bind: "192.168.1.10", port: 7300 })).toBe(
      "http://192.168.1.10:7300/mcp"
    )
    expect(lanMcpUrl({ bind: "::1", port: 7420 })).toBe("http://[::1]:7420/mcp")
    expect(lanMcpUrl({ bind: "0.0.0.0", port: 7420 })).toMatch(
      /^http:\/\/[0-9.]+:7420\/mcp$/
    )
  })

  it("reports the LAN URL, public URL and remote access state", async () => {
    gateway = await startTestGateway()
    const gw = gateway
    gw.store.mutate((state) => {
      state.settings.bind = "127.0.0.1"
      state.settings.port = 7420
    })
    const local = await gw.call("/api/connect")
    expect(local.status).toBe(200)
    expect(local.json).toEqual({
      lanMcpUrl: "http://127.0.0.1:7420/mcp",
      publicMcpUrl: null,
      remoteAccessOn: false,
    })

    gw.store.mutate((state) => {
      state.settings.publicUrl = "https://gateway.example.test/"
    })
    const publicInfo = await gw.call("/api/connect")
    expect(publicInfo.json).toEqual({
      lanMcpUrl: "http://127.0.0.1:7420/mcp",
      publicMcpUrl: "https://gateway.example.test/mcp",
      remoteAccessOn: true,
    })
  })
})
