import type { ServerResponse } from "node:http"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { HomeConfig } from "../home/contract.ts"
import { startTestGateway, type TestGateway } from "./routes/test-gateway.ts"

const home: HomeConfig = {
  targets: [{ id: "files", name: "Files", room: "Office", kind: "workspace" }],
  grants: [],
}

let gateway: TestGateway | undefined

afterEach(async () => {
  vi.restoreAllMocks()
  await gateway?.close()
  gateway = undefined
})

function fakeResponse() {
  const writes: string[] = []
  const res = {
    writeHead() {},
    write(chunk: string) {
      writes.push(String(chunk))
      return true
    },
    once() {},
    writableEnded: false,
    writableNeedDrain: false,
    end() {},
    destroy() {},
  } as unknown as ServerResponse
  return { res, writes }
}

describe("dashboard realtime events", () => {
  it("publishes keys and requests snapshots", async () => {
    gateway = await startTestGateway({ home })
    const gw = gateway
    const { res, writes } = fakeResponse()
    gw.app.events.subscribe(res)

    await gw.call("/api/keys", {
      body: { name: "Script", role: "viewer", tools: [] },
    })
    await vi.waitFor(() => {
      expect(writes.join("")).toContain("event: keys")
    })
    expect(writes.join("")).toContain('"changed":"created"')

    const target = gw.store.read("home").targets[0]
    await gw.app.workspace
      .forPrincipal("key:test", [target])
      .pick("files", "Pick a file")
    await vi.waitFor(() => {
      expect(writes.join("")).toContain("event: requests")
    })
    expect(writes.join("")).toContain('"count":1')
  })

  it("sends a requests snapshot when the event stream opens", async () => {
    gateway = await startTestGateway({ home })
    const gw = gateway
    const target = gw.store.read("home").targets[0]
    await gw.app.workspace
      .forPrincipal("key:test", [target])
      .pick("files", "Pick a file")

    const controller = new AbortController()
    const response = await fetch(gw.running.mainUrl + "/api/events", {
      headers: { cookie: gw.cookie },
      signal: controller.signal,
    })
    expect(response.status).toBe(200)
    const reader = response.body!.getReader()
    let text = ""
    const deadline = Date.now() + 3000
    while (!text.includes("event: requests") && Date.now() < deadline) {
      const chunk = await reader.read()
      if (chunk.done) break
      text += new TextDecoder().decode(chunk.value)
    }
    controller.abort()
    expect(text).toContain("event: hello")
    expect(text).toContain("event: requests")
    expect(text).toContain('"count":1')
  })
})
