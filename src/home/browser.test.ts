import { spawn, type ChildProcess } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import type { ToolContext } from "../types.ts"
import { ToolInputError } from "../tools/validate.ts"
import { browserControlTool, browserReadSharedTabTool, tools } from "./browser.ts"
import { HomeToolError, type HomeTarget } from "./contract.ts"

const NOW = 1_700_000_000_000
const TOKEN_ENV = "OFIOFO_BROWSER_TOKEN"
const TOKEN = "unit-test-token-value"

const BROWSER_TARGET: HomeTarget = {
  id: "workstation",
  name: "Workstation Chrome",
  room: "Office",
  kind: "browser",
  endpoint: "http://127.0.0.1:7431",
  tokenEnv: TOKEN_ENV,
  origins: ["https://example.com", "https://app.example.com"],
}

const OTHER_TARGET: HomeTarget = {
  id: "kitchen-light",
  name: "Kitchen light",
  room: "Kitchen",
  kind: "entity",
  entityId: "light.kitchen",
}

interface FetchCall {
  url: string
  init: Record<string, unknown>
}

function pngBytes(payload = "fake-png"): Uint8Array {
  return new Uint8Array([
    ...Buffer.from("89504e470d0a1a0a", "hex"),
    ...new TextEncoder().encode(payload),
  ])
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function makeCtx(options: {
  targets?: HomeTarget[]
  principal?: string
  fetchImpl?: (url: string, init: Record<string, unknown>) => Promise<Response>
  configured?: boolean
} = {}) {
  const calls: FetchCall[] = []
  const fetchImpl = options.fetchImpl ?? (async () => jsonResponse({ ok: true, tabs: [] }))
  const ctx = {
    devices: {
      adbDevices: () => [],
      adbDevice: () => null,
      homeAssistant: () => null,
      status: () => [],
    },
    home: options.configured === false ? undefined : {
      targets: options.targets ?? [BROWSER_TARGET, OTHER_TARGET],
      ha: {
        state: async () => { throw new Error("ha must not be called") },
        service: async () => { throw new Error("ha must not be called") },
        snapshot: async () => { throw new Error("ha must not be called") },
      },
      captureAndroid: async () => { throw new Error("adb must not be called") },
      events: () => ({ events: [], connected: false, gapSince: null }),
      principal: options.principal ?? "key:operator-a",
    },
    exec: async () => { throw new Error("exec must not be called") },
    fetch: (async (url: unknown, init?: unknown) => {
      const record = { url: String(url), init: (init ?? {}) as Record<string, unknown> }
      calls.push(record)
      return fetchImpl(record.url, record.init)
    }) as unknown as typeof fetch,
    now: () => NOW,
  } as unknown as ToolContext
  return { ctx, calls }
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error("expected the call to reject")
}

function expectCode(error: unknown, code: string): void {
  expect(error).toBeInstanceOf(HomeToolError)
  expect((error as HomeToolError).code).toBe(code)
}

const savedToken = process.env[TOKEN_ENV]

beforeAll(() => {
  process.env[TOKEN_ENV] = TOKEN
})

afterEach(() => {
  if (savedToken === undefined) delete process.env[TOKEN_ENV]
  else process.env[TOKEN_ENV] = savedToken
  process.env[TOKEN_ENV] = TOKEN
})

describe("browser tools registration", () => {
  it("exports exactly the read and control tools with the right effects", () => {
    expect(tools).toEqual([browserReadSharedTabTool, browserControlTool])
    expect(browserReadSharedTabTool.name).toBe("browser_read_shared_tab")
    expect(browserReadSharedTabTool.effect).toBe("read")
    expect(browserReadSharedTabTool.tags).toEqual(["browser"])
    expect(browserControlTool.name).toBe("browser_control")
    expect(browserControlTool.effect).toBe("write")
    expect(browserControlTool.tags).toEqual(["browser"])
    for (const tool of tools) {
      expect(tool.inputSchema).toMatchObject({ type: "object", additionalProperties: false })
    }
    const controlProps = browserControlTool.inputSchema.properties as Record<string, Record<string, unknown>>
    expect(Object.keys(controlProps)).toEqual(expect.arrayContaining([
      "targetId", "action", "handle", "url", "ref", "snapshotId", "value", "key", "deltaY", "message",
    ]))
    expect(controlProps.snapshotId?.type).toBe("number")
    expect(controlProps.deltaY?.type).toBe("number")
    expect(browserControlTool.description.toLowerCase()).toContain("never retried")
    expect(browserReadSharedTabTool.description.toLowerCase()).toContain("read-only")
  })
})

describe("browser_read_shared_tab scope and validation", () => {
  it("fails unavailable without home context, for unknown targets, and for non-browser targets", async () => {
    const noHome = makeCtx({ configured: false })
    expectCode(await rejectionOf(browserReadSharedTabTool.run(noHome.ctx, { targetId: "workstation" })), "unavailable")
    expect(noHome.calls).toEqual([])

    const { ctx, calls } = makeCtx()
    for (const targetId of ["missing", "kitchen-light"]) {
      expectCode(await rejectionOf(browserReadSharedTabTool.run(ctx, { targetId })), "unavailable")
    }
    expect(calls).toEqual([])
  })

  it("rejects unknown arguments including code/eval-style fields before any fetch", async () => {
    const { ctx, calls } = makeCtx()
    for (const input of [
      { targetId: "workstation", code: "return await page.title()" },
      { targetId: "workstation", eval: "document.title" },
      { targetId: "workstation", endpoint: "http://127.0.0.1:1" },
      { targetId: "workstation", tab: 42 },
      { targetId: "workstation", action: "execute" },
      { targetId: "workstation", action: "snapshot" },
      { targetId: "workstation", action: "snapshot", handle: "bad handle!" },
      { targetId: "workstation", action: "list", handle: "12345678-1234-1234-1234-123456789012" },
      { targetId: "" },
      { targetId: 42 },
    ]) {
      const error = await rejectionOf(browserReadSharedTabTool.run(ctx, input as Record<string, unknown>))
      expect(error).toBeInstanceOf(ToolInputError)
    }
    expect(calls).toEqual([])
  })

  it("fails unavailable without contacting the companion when the token env var is unset", async () => {
    delete process.env[TOKEN_ENV]
    delete process.env.OFIOFO_COMPANION_BROWSER_TOKEN
    const { ctx, calls } = makeCtx()
    expectCode(await rejectionOf(browserReadSharedTabTool.run(ctx, { targetId: "workstation" })), "unavailable")
    expect(calls).toEqual([])
    process.env[TOKEN_ENV] = TOKEN
  })

  it("refuses off-host HTTP endpoints and credentialed endpoints", async () => {
    const offHost: HomeTarget = { ...BROWSER_TARGET, id: "remote", endpoint: "http://browser.example.com:7431" }
    const credentialed: HomeTarget = { ...BROWSER_TARGET, id: "remote2", endpoint: "http://user:pass@127.0.0.1:7431" }
    const { ctx, calls } = makeCtx({ targets: [offHost, credentialed] })
    expectCode(await rejectionOf(browserReadSharedTabTool.run(ctx, { targetId: "remote" })), "unsupported")
    expectCode(await rejectionOf(browserReadSharedTabTool.run(ctx, { targetId: "remote2" })), "unavailable")
    expect(calls).toEqual([])
  })
})

describe("browser_read_shared_tab companion protocol", () => {
  it("lists tabs with the bearer token, principal and allowlist, and sanitizes results", async () => {
    const { ctx, calls } = makeCtx({
      fetchImpl: async () => jsonResponse({
        ok: true,
        tabs: [
          {
            handle: "12345678-1234-1234-1234-123456789012",
            kind: "lent",
            origin: "https://example.com",
            url: "https://example.com/inbox?token=secret#frag",
            title: "Inbox",
            leased: true,
          },
          {
            handle: "22345678-1234-1234-1234-123456789012",
            kind: "lent",
            origin: "https://evil.example",
            url: "https://evil.example/",
            title: "Nope",
            leased: false,
          },
          { handle: "short", kind: "lent", origin: "https://example.com", url: "https://example.com/", title: "x" },
          { handle: "32345678-1234-1234-1234-123456789012", kind: "other", origin: "https://example.com", url: "https://example.com/", title: "x" },
        ],
      }),
    })
    const result = (await browserReadSharedTabTool.run(ctx, { targetId: "workstation" })) as {
      targetId: string
      action: string
      tabs: Array<Record<string, unknown>>
    }
    expect(result.targetId).toBe("workstation")
    expect(result.action).toBe("list")
    expect(result.tabs).toEqual([{
      handle: "12345678-1234-1234-1234-123456789012",
      kind: "lent",
      origin: "https://example.com",
      url: "https://example.com/inbox",
      title: "Inbox",
      leased: true,
    }])
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe("http://127.0.0.1:7431/v1/browser")
    const init = calls[0]?.init ?? {}
    expect(init.method).toBe("POST")
    expect(init.redirect).toBe("error")
    expect(init.headers).toMatchObject({
      authorization: `Bearer ${TOKEN}`,
      "x-ofiofo-principal": "key:operator-a",
      "content-type": "application/json",
    })
    expect(JSON.parse(String(init.body))).toEqual({
      action: "list",
      principal: "key:operator-a",
      allowedOrigins: ["https://example.com", "https://app.example.com"],
    })
  })

  it("returns a bounded snapshot with its snapshot id", async () => {
    const longText = `line\n${"x".repeat(200_000)}`
    const { ctx } = makeCtx({
      fetchImpl: async () => jsonResponse({
        ok: true,
        handle: "12345678-1234-1234-1234-123456789012",
        origin: "https://example.com",
        url: "https://example.com/inbox?secret=1",
        title: "Inbox",
        snapshotId: 7,
        snapshot: longText,
      }),
    })
    const result = (await browserReadSharedTabTool.run(ctx, {
      targetId: "workstation",
      action: "snapshot",
      handle: "12345678-1234-1234-1234-123456789012",
    })) as Record<string, unknown>
    expect(result).toMatchObject({
      targetId: "workstation",
      action: "snapshot",
      origin: "https://example.com",
      url: "https://example.com/inbox",
      snapshotId: 7,
    })
    expect((result.snapshot as string).length).toBeLessThanOrEqual(120_000)
  })

  it("keeps public snapshot JSON below the gateway limit even under worst-case escaping", async () => {
    // Lone surrogates and quotes/backslashes expand to six/two bytes each in
    // JSON; 40k of them would be ~480 KiB untruncated.
    const nasty = ("\ud800\"\\").repeat(60_000)
    const { ctx } = makeCtx({
      fetchImpl: async () => jsonResponse({
        ok: true,
        origin: "https://example.com",
        url: "https://example.com/inbox",
        title: "Inbox",
        snapshotId: 3,
        snapshot: nasty,
      }),
    })
    const result = await browserReadSharedTabTool.run(ctx, {
      targetId: "workstation",
      action: "snapshot",
      handle: "12345678-1234-1234-1234-123456789012",
    }) as { snapshot: string }
    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(224 * 1024)
    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThan(256 * 1024)
    expect(result.snapshot.length).toBeGreaterThan(0)
    expect(result.snapshot.length).toBeLessThan(nasty.length)
    expect(nasty.startsWith(result.snapshot)).toBe(true)
  })

  it("rejects snapshots whose origin is outside the allowlist", async () => {
    const { ctx } = makeCtx({
      fetchImpl: async () => jsonResponse({
        ok: true,
        origin: "https://evil.example",
        url: "https://evil.example/",
        title: "x",
        snapshotId: 1,
        snapshot: "page",
      }),
    })
    const error = await rejectionOf(browserReadSharedTabTool.run(ctx, {
      targetId: "workstation",
      action: "snapshot",
      handle: "12345678-1234-1234-1234-123456789012",
    }))
    expectCode(error, "unsupported")
  })

  it("returns screenshots through the bounded image envelope", async () => {
    const bytes = pngBytes()
    const { ctx } = makeCtx({
      fetchImpl: async () => jsonResponse({
        ok: true,
        origin: "https://example.com",
        mimeType: "image/png",
        data: Buffer.from(bytes).toString("base64"),
      }),
    })
    const result = (await browserReadSharedTabTool.run(ctx, {
      targetId: "workstation",
      action: "screenshot",
      handle: "12345678-1234-1234-1234-123456789012",
    })) as { image: { mimeType: string; data: string; capturedAt: number } }
    expect(result.image).toEqual({
      mimeType: "image/png",
      data: Buffer.from(bytes).toString("base64"),
      capturedAt: NOW,
    })
  })

  it("rejects oversized screenshots as too_large", async () => {
    const big = Buffer.alloc(200 * 1024)
    big.set(Buffer.from("89504e470d0a1a0a", "hex"))
    const { ctx } = makeCtx({
      fetchImpl: async () => jsonResponse({
        ok: true,
        origin: "https://example.com",
        mimeType: "image/png",
        data: big.toString("base64"),
      }),
    })
    const error = await rejectionOf(browserReadSharedTabTool.run(ctx, {
      targetId: "workstation",
      action: "screenshot",
      handle: "12345678-1234-1234-1234-123456789012",
    }))
    expectCode(error, "too_large")
  })
})

describe("browser_control validation", () => {
  const HANDLE = "12345678-1234-1234-1234-123456789012"

  it("rejects malformed action combinations before any fetch", async () => {
    const { ctx, calls } = makeCtx()
    const invalidInputs: Array<Record<string, unknown>> = [
      { targetId: "workstation" },
      { targetId: "workstation", action: "open" },
      { targetId: "workstation", action: "open", url: "chrome://settings" },
      { targetId: "workstation", action: "open", url: "file:///etc/passwd" },
      { targetId: "workstation", action: "open", url: "https://user:pass@example.com/" },
      { targetId: "workstation", action: "open", url: "https://example.com/", handle: HANDLE },
      { targetId: "workstation", action: "click", handle: HANDLE },
      { targetId: "workstation", action: "click", handle: HANDLE, ref: "x12" },
      { targetId: "workstation", action: "click", handle: HANDLE, ref: "e12", value: "nope" },
      { targetId: "workstation", action: "click", handle: HANDLE, ref: "e12", snapshotId: "3" },
      { targetId: "workstation", action: "click", handle: HANDLE, ref: "e12" },
      { targetId: "workstation", action: "fill", handle: HANDLE, ref: "e2", value: "x" },
      { targetId: "workstation", action: "hover", handle: HANDLE, ref: "e1" },
      { targetId: "workstation", action: "press", handle: HANDLE, key: "Enter", ref: "e2" },
      { targetId: "workstation", action: "scroll", handle: HANDLE, ref: "e2", deltaY: 10 },
      { targetId: "workstation", action: "fill", handle: HANDLE, ref: "e2" },
      { targetId: "workstation", action: "select", handle: HANDLE, ref: "e2", value: "" },
      { targetId: "workstation", action: "press", handle: HANDLE },
      { targetId: "workstation", action: "press", handle: HANDLE, key: "Enter", snapshotId: 1 },
      { targetId: "workstation", action: "scroll", handle: HANDLE },
      { targetId: "workstation", action: "scroll", handle: HANDLE, deltaY: 1.5 },
      { targetId: "workstation", action: "scroll", handle: HANDLE, deltaY: 100_000 },
      { targetId: "workstation", action: "hover", handle: HANDLE, ref: "e1", url: "https://example.com/" },
      { targetId: "workstation", action: "handoff", handle: HANDLE },
      { targetId: "workstation", action: "handoff", handle: HANDLE, message: "sign in", ref: "e1" },
      { targetId: "workstation", action: "close", handle: HANDLE, ref: "e1" },
      { targetId: "workstation", action: "navigate", handle: HANDLE },
      { targetId: "workstation", action: "eval", handle: HANDLE, value: "1" },
      { targetId: "workstation", action: "click", handle: HANDLE, ref: "e1", code: "x" },
    ]
    for (const input of invalidInputs) {
      const error = await rejectionOf(browserControlTool.run(ctx, input))
      expect(error).toBeInstanceOf(ToolInputError)
    }
    expect(calls).toEqual([])
  })

  it("rejects open/navigate to origins outside the target allowlist without fetching", async () => {
    const { ctx, calls } = makeCtx()
    const openError = await rejectionOf(browserControlTool.run(ctx, {
      targetId: "workstation",
      action: "open",
      url: "https://evil.example/phish",
    }))
    expectCode(openError, "unsupported")
    const navError = await rejectionOf(browserControlTool.run(ctx, {
      targetId: "workstation",
      action: "navigate",
      handle: HANDLE,
      url: "https://sub.example.com.evil.example/",
    }))
    expectCode(navError, "unsupported")
    expect(calls).toEqual([])
  })

  it("sends a bounded click exactly once with ref and snapshot id", async () => {
    const { ctx, calls } = makeCtx({
      fetchImpl: async () => jsonResponse({
        ok: true,
        handle: HANDLE,
        origin: "https://example.com",
        url: "https://example.com/next?token=secret",
        title: "Next",
        snapshotId: 8,
      }),
    })
    const result = (await browserControlTool.run(ctx, {
      targetId: "workstation",
      action: "click",
      handle: HANDLE,
      ref: "e12",
      snapshotId: 7,
    })) as Record<string, unknown>
    expect(result).toEqual({
      status: "accepted",
      targetId: "workstation",
      action: "click",
      handle: HANDLE,
      origin: "https://example.com",
      url: "https://example.com/next",
      title: "Next",
      snapshotId: 8,
    })
    expect(calls).toHaveLength(1)
    expect(JSON.parse(String(calls[0]?.init.body))).toMatchObject({
      action: "click",
      handle: HANDLE,
      ref: "e12",
      snapshotId: 7,
      principal: "key:operator-a",
    })
  })
})

describe("browser companion error mapping", () => {
  const cases: Array<{
    name: string
    fetchImpl: () => Promise<Response>
    code: string
  }> = [
    {
      name: "401 maps to unavailable without leaking the token",
      fetchImpl: async () => jsonResponse({ ok: false, error: { code: "unauthorized", message: `bad token ${TOKEN}` } }, 401),
      code: "unavailable",
    },
    {
      name: "404 stale handle maps to unavailable",
      fetchImpl: async () => jsonResponse({ ok: false, error: { code: "not_found", message: "no tab" } }, 404),
      code: "unavailable",
    },
    {
      name: "409 lease conflict maps to unavailable",
      fetchImpl: async () => jsonResponse({ ok: false, error: { code: "conflict", message: "held by key:other" } }, 409),
      code: "unavailable",
    },
    {
      name: "unsupported origin maps to unsupported",
      fetchImpl: async () => jsonResponse({ ok: false, error: { code: "unsupported_origin", message: "no" } }, 409),
      code: "unsupported",
    },
    {
      name: "refused field maps to unsupported",
      fetchImpl: async () => jsonResponse({ ok: false, error: { code: "refused", message: "password" } }, 422),
      code: "unsupported",
    },
    {
      name: "400 maps to invalid",
      fetchImpl: async () => jsonResponse({ ok: false, error: { code: "invalid", message: "bad" } }, 400),
      code: "invalid",
    },
    {
      name: "503 maps to offline",
      fetchImpl: async () => jsonResponse({ ok: false, error: { code: "unavailable", message: "down" } }, 503),
      code: "offline",
    },
    {
      name: "redirects are not followed",
      fetchImpl: async () => new Response(null, { status: 302, headers: { location: "https://evil.example/" } }),
      code: "unavailable",
    },
    {
      name: "transport redirect errors are not followed",
      fetchImpl: async () => { throw new Error("fetch failed: redirect mode is error") },
      code: "unavailable",
    },
    {
      name: "timeouts map to timeout",
      fetchImpl: async () => {
        const error = new Error("timed out")
        error.name = "TimeoutError"
        throw error
      },
      code: "timeout",
    },
    {
      name: "connection failures map to offline",
      fetchImpl: async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:7431") },
      code: "offline",
    },
    {
      name: "oversized responses map to too_large",
      fetchImpl: async () => new Response("x".repeat(1024 * 1024 + 16), { status: 200 }),
      code: "too_large",
    },
    {
      name: "malformed JSON maps to unavailable",
      fetchImpl: async () => new Response("not json", { status: 200 }),
      code: "unavailable",
    },
  ]

  for (const entry of cases) {
    it(entry.name, async () => {
      const { ctx } = makeCtx({ fetchImpl: entry.fetchImpl })
      const error = await rejectionOf(browserReadSharedTabTool.run(ctx, { targetId: "workstation" }))
      expectCode(error, entry.code)
      expect((error as Error).message).not.toContain(TOKEN)
      expect((error as Error).message).not.toContain("key:other")
    })
  }
})

// ---------------------------------------------------------------------------
// Loopback integration: gateway tools -> real companion process (HTTP) ->
// fake upstream `browse mcp` (plain tools, NDJSON JSON-RPC) with JSON-file
// state the test can mutate (revoke, redirect, failures). The real browse
// binary and any real browser are never started.
// ---------------------------------------------------------------------------

const FAKE_UPSTREAM = String.raw`
import fs from "node:fs";
import readline from "node:readline";
const statePath = process.env.FAKE_BROWSE_STATE;
const load = () => JSON.parse(fs.readFileSync(statePath, "utf8"));
const save = (s) => fs.writeFileSync(statePath, JSON.stringify(s));
const snapshotText = [
  '- button "Save" [ref=e1]',
  '- textbox "Search" [ref=e2]',
  '- textbox "Password" [ref=e3]',
  '- combobox "Sort" [ref=e4]',
  '- button "Broken" [ref=e9]',
].join("\n");
const refs = ["e1", "e2", "e3", "e4"];
const rl = readline.createInterface({ input: process.stdin });
let id = 0;
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\n"); }
function jsonResult(value) { return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value }; }
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method && msg.id === undefined) return;
  const reply = (result) => send({ jsonrpc: "2.0", id: msg.id, result });
  if (msg.method === "initialize") { reply({ protocolVersion: "2025-11-25", capabilities: { tools: {} } }); return; }
  if (msg.method !== "tools/call") { reply({}); return; }
  const name = msg.params.name;
  const args = msg.params.arguments || {};
  const state = load();
  state.calls[name] = (state.calls[name] || 0) + 1;
  const forbidden = ["execute", "eval", "network", "console", "recording", "settings", "upload", "emulate", "webmcp", "dialog", "pdf"];
  if (forbidden.includes(name)) {
    state.forbiddenCalls = (state.forbiddenCalls || 0) + 1;
    save(state);
    reply({ content: [{ type: "text", text: "forbidden tool" }], isError: true });
    return;
  }
  const tabById = (tabId) => state.tabs.find((t) => t.tab === tabId);
  if (name === "tabs") {
    if ((args.action || "list") === "list") { save(state); reply(jsonResult({ tabs: state.tabs })); return; }
    if (args.action === "close") {
      const before = state.tabs.length;
      state.tabs = state.tabs.filter((t) => t.tab !== args.tab);
      state.closedCount = (state.closedCount || 0) + (before - state.tabs.length);
      save(state);
      reply(jsonResult({ closed: [args.tab] }));
      return;
    }
    save(state);
    reply(jsonResult({ tabs: state.tabs }));
    return;
  }
  if (name === "navigate") {
    let tab;
    if (args.tab !== undefined && args.tab !== null) {
      tab = tabById(args.tab);
      if (!tab) { save(state); reply({ content: [{ type: "text", text: "no such tab" }], isError: true }); return; }
    } else {
      state.nextTabId += 1;
      tab = { tab: state.nextTabId, url: "about:blank", title: "", lent: false, group: args.group || null };
      state.tabs.push(tab);
    }
    const redirect = state.redirects && state.redirects[args.url];
    tab.url = redirect || args.url;
    tab.title = "Opened";
    save(state);
    reply(jsonResult({ tab: tab.tab, url: tab.url, title: tab.title, navigated: true }));
    return;
  }
  if (name === "status") { save(state); reply(jsonResult({ connected: true, tabs: state.tabs })); return; }
  const tab = tabById(args.tab);
  if (!tab) { save(state); reply({ content: [{ type: "text", text: "no such tab" }], isError: true }); return; }
  if (name === "snapshot") { save(state); reply({ content: [{ type: "text", text: snapshotText }] }); return; }
  if (name === "screenshot") {
    save(state);
    const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("fake-shot")]);
    reply({ content: [
      { type: "text", text: JSON.stringify({ width: 800, height: 600, format: "png" }) },
      { type: "image", data: png.toString("base64"), mimeType: "image/png" },
    ] });
    return;
  }
  if (name === "handoff") {
    const outcome = state.handoffOutcome || "continued";
    const respond = () => reply(outcome === "continued"
      ? jsonResult({ outcome, tab: tab.tab })
      : { content: [{ type: "text", text: JSON.stringify({ outcome, tab: tab.tab }) }], isError: true, structuredContent: { outcome, tab: tab.tab } });
    save(state);
    if (state.handoffDelayMs) setTimeout(respond, state.handoffDelayMs);
    else respond();
    return;
  }
  // click/fill/press/select/scroll/hover
  state.actions.push({ tool: name, tab: tab.tab, ref: args.ref ?? null, value: args.value ?? args.values ?? args.key ?? args.deltaY ?? null });
  if (args.ref && !refs.includes(args.ref)) {
    save(state);
    reply({ content: [{ type: "text", text: String(args.ref) + " is not in the latest snapshot (stale)" }], isError: true });
    return;
  }
  if (state.clickRedirectUrl && name === "click") {
    tab.url = state.clickRedirectUrl;
    state.clickRedirectUrl = null;
  }
  save(state);
  reply(jsonResult({ tab: tab.tab, url: tab.url, title: tab.title }));
});
`

interface FakeTab {
  tab: number
  url: string
  title: string
  lent: boolean
  group?: string | null
}

interface FakeState {
  tabs: FakeTab[]
  nextTabId: number
  redirects: Record<string, string>
  clickRedirectUrl: string | null
  handoffOutcome: string
  handoffDelayMs: number
  calls: Record<string, number>
  actions: Array<Record<string, unknown>>
  closedCount: number
  forbiddenCalls: number
}

function initialFakeState(): FakeState {
  return {
    tabs: [
      { tab: 42, url: "https://example.com/inbox?token=secret", title: "Inbox", lent: true },
      { tab: 43, url: "https://other.example/page", title: "Other", lent: true },
      { tab: 44, url: "https://example.com/agent-tab", title: "Someone else's agent tab", lent: false, group: "other-agent" },
      { tab: 45, url: "chrome://settings", title: "Settings", lent: true },
    ],
    nextTabId: 45,
    redirects: {},
    clickRedirectUrl: null,
    handoffOutcome: "continued",
    handoffDelayMs: 0,
    calls: {},
    actions: [],
    closedCount: 0,
    forbiddenCalls: 0,
  }
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

describe("browser loopback integration (fake upstream)", () => {
  let dir: string
  let statePath: string
  let companion: ChildProcess
  let port: number
  let home: { principal: string }

  const loadState = (): FakeState => JSON.parse(fs.readFileSync(statePath, "utf8")) as FakeState
  const saveState = (state: FakeState): void => { fs.writeFileSync(statePath, JSON.stringify(state)) }

  function integrationCtx(): ToolContext {
    // Real fetch: gateway tool -> HTTP companion -> fake browse mcp.
    home.principal = home.principal || "key:operator-a"
    return {
      devices: {
        adbDevices: () => [],
        adbDevice: () => null,
        homeAssistant: () => null,
        status: () => [],
      },
      home: {
        targets: [{
          ...BROWSER_TARGET,
          endpoint: `http://127.0.0.1:${port}`,
        }],
        ha: {
          state: async () => { throw new Error("ha must not be called") },
          service: async () => { throw new Error("ha must not be called") },
          snapshot: async () => { throw new Error("ha must not be called") },
        },
        captureAndroid: async () => { throw new Error("adb must not be called") },
        events: () => ({ events: [], connected: false, gapSince: null }),
        get principal() { return home.principal },
      },
      exec: async () => { throw new Error("exec must not be called") },
      fetch: globalThis.fetch,
      now: () => NOW,
    } as unknown as ToolContext
  }

  const read = (input: Record<string, unknown>) => browserReadSharedTabTool.run(integrationCtx(), input)
  const control = (input: Record<string, unknown>) => browserControlTool.run(integrationCtx(), input)

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ofi-browser-test-"))
    statePath = path.join(dir, "fake-state.json")
    saveState(initialFakeState())
    const fakePath = path.join(dir, "fake-browse.mjs")
    fs.writeFileSync(fakePath, FAKE_UPSTREAM)
    port = await freePort()
    home = { principal: "key:operator-a" }
    const companionPath = path.join(process.cwd(), "companion/browser.mjs")
    companion = spawn(process.execPath, [companionPath], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        [TOKEN_ENV]: TOKEN,
        OFIOFO_BROWSER_PORT: String(port),
        OFIOFO_BROWSE_BIN: process.execPath,
        OFIOFO_BROWSE_MCP_ARGS_JSON: JSON.stringify([fakePath]),
        FAKE_BROWSE_STATE: statePath,
      },
    })
    const deadline = Date.now() + 10_000
    for (;;) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/healthz`)
        if (response.ok) break
      } catch { /* not up yet */ }
      if (Date.now() > deadline) throw new Error("companion did not start")
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }, 30_000)

  afterAll(async () => {
    companion?.kill("SIGTERM")
    await new Promise((resolve) => setTimeout(resolve, 300))
    companion?.kill("SIGKILL")
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it("lent tab: list hides unrelated tabs, viewer reads, operator leases and acts once", async () => {
    home.principal = "key:viewer"
    const listed = (await read({ targetId: "workstation", action: "list" })) as {
      tabs: Array<{ handle: string; kind: string; url: string; origin: string }>
    }
    expect(listed.tabs).toHaveLength(1)
    expect(listed.tabs[0]?.kind).toBe("lent")
    expect(listed.tabs[0]?.origin).toBe("https://example.com")
    expect(listed.tabs[0]?.url).toBe("https://example.com/inbox")
    const lentHandle = listed.tabs[0]?.handle as string
    expect(lentHandle).toMatch(/^[\w-]{8,128}$/)

    const snap = (await read({
      targetId: "workstation", action: "snapshot", handle: lentHandle,
    })) as { snapshot: string; snapshotId: number }
    expect(snap.snapshot).toContain('[ref=e2]')
    expect(snap.snapshotId).toBeGreaterThanOrEqual(1)

    // Operator A acquires the lease by clicking.
    home.principal = "key:operator-a"
    const click = (await control({
      targetId: "workstation", action: "click", handle: lentHandle, ref: "e1", snapshotId: snap.snapshotId,
    })) as Record<string, unknown>
    expect(click.status).toBe("accepted")
    expect(loadState().actions.filter((a) => a.tool === "click")).toHaveLength(1)

    // Operator B cannot mutate the leased lent tab, but may still read it.
    home.principal = "key:operator-b"
    const bSnap = (await read({
      targetId: "workstation", action: "snapshot", handle: lentHandle,
    })) as { snapshotId: number }
    expect(bSnap.snapshotId).toBeGreaterThan(snap.snapshotId)
    expectCode(await rejectionOf(control({
      targetId: "workstation", action: "click", handle: lentHandle, ref: "e1", snapshotId: bSnap.snapshotId,
    })), "unavailable")
    expect(loadState().actions.filter((a) => a.tool === "click")).toHaveLength(1)

    // Back to A: fresh snapshot, password-like fill refused before upstream.
    home.principal = "key:operator-a"
    const snap2 = (await read({
      targetId: "workstation", action: "snapshot", handle: lentHandle,
    })) as { snapshotId: number }
    expectCode(await rejectionOf(control({
      targetId: "workstation", action: "fill", handle: lentHandle, ref: "e3", value: "hunter2", snapshotId: snap2.snapshotId,
    })), "unsupported")
    expect(loadState().actions.filter((a) => a.tool === "fill")).toHaveLength(0)

    const fill = (await control({
      targetId: "workstation", action: "fill", handle: lentHandle, ref: "e2", value: "hello", snapshotId: snap2.snapshotId,
    })) as Record<string, unknown>
    expect(fill.status).toBe("accepted")

    // Stale snapshotId fails closed without reaching upstream again.
    const clicksBefore = loadState().actions.filter((a) => a.tool === "click").length
    expectCode(await rejectionOf(control({
      targetId: "workstation", action: "click", handle: lentHandle, ref: "e1", snapshotId: snap2.snapshotId,
    })), "unavailable")
    expect(loadState().actions.filter((a) => a.tool === "click")).toHaveLength(clicksBefore)

    // Broken ref: upstream errors once; the gateway never retries a mutation.
    const snap3 = (await read({
      targetId: "workstation", action: "snapshot", handle: lentHandle,
    })) as { snapshotId: number }
    expectCode(await rejectionOf(control({
      targetId: "workstation", action: "click", handle: lentHandle, ref: "e9", snapshotId: snap3.snapshotId,
    })), "unavailable")
    expect(loadState().actions.filter((a) => a.tool === "click" && a.ref === "e9")).toHaveLength(1)

    // Revoke: the user takes the lent tab back upstream; the handle goes stale.
    const state = loadState()
    state.tabs = state.tabs.filter((tab) => tab.tab !== 42)
    saveState(state)
    expectCode(await rejectionOf(read({
      targetId: "workstation", action: "snapshot", handle: lentHandle,
    })), "unavailable")
    const afterRevoke = (await read({ targetId: "workstation", action: "list" })) as { tabs: unknown[] }
    expect(afterRevoke.tabs).toEqual([])
  }, 30_000)

  it("managed tab: open, lease exclusivity, redirect scope, handoff and close", async () => {
    home.principal = "key:operator-a"
    const opened = (await control({
      targetId: "workstation", action: "open", url: "https://app.example.com/dashboard",
    })) as { handle: string; origin: string }
    expect(opened.origin).toBe("https://app.example.com")
    const managed = opened.handle
    expect(loadState().tabs.some((tab) => tab.url === "https://app.example.com/dashboard" && tab.lent === false)).toBe(true)

    // Another principal cannot see or act on A's managed tab.
    home.principal = "key:operator-b"
    expectCode(await rejectionOf(read({
      targetId: "workstation", action: "snapshot", handle: managed,
    })), "unavailable")
    expectCode(await rejectionOf(control({
      targetId: "workstation", action: "click", handle: managed, ref: "e1", snapshotId: 1,
    })), "unavailable")

    home.principal = "key:operator-a"
    const snap = (await read({
      targetId: "workstation", action: "snapshot", handle: managed,
    })) as { snapshotId: number }
    const filled = (await control({
      targetId: "workstation", action: "fill", handle: managed, ref: "e2", value: "query", snapshotId: snap.snapshotId,
    })) as Record<string, unknown>
    expect(filled.status).toBe("accepted")

    const snap2 = (await read({
      targetId: "workstation", action: "snapshot", handle: managed,
    })) as { snapshotId: number }
    await control({ targetId: "workstation", action: "hover", handle: managed, ref: "e1", snapshotId: snap2.snapshotId })
    const snap3 = (await read({
      targetId: "workstation", action: "snapshot", handle: managed,
    })) as { snapshotId: number }
    await control({ targetId: "workstation", action: "select", handle: managed, ref: "e4", value: "newest", snapshotId: snap3.snapshotId })
    await control({ targetId: "workstation", action: "press", handle: managed, key: "Enter" })
    await control({ targetId: "workstation", action: "scroll", handle: managed, deltaY: 600 })

    // Wrong-origin open never reaches upstream navigate (gateway pre-check).
    const navBefore = loadState().calls.navigate ?? 0
    expectCode(await rejectionOf(control({
      targetId: "workstation", action: "open", url: "https://evil.example/phish",
    })), "unsupported")
    expect(loadState().calls.navigate ?? 0).toBe(navBefore)

    // Redirect on open to a disallowed origin: fail closed and clean up the tab.
    const state = loadState()
    state.redirects = { "https://example.com/redir": "https://evil.example/landing" }
    saveState(state)
    expectCode(await rejectionOf(control({
      targetId: "workstation", action: "open", url: "https://example.com/redir",
    })), "unsupported")
    expect(loadState().tabs.some((tab) => tab.url.includes("evil.example"))).toBe(false)

    // Cross-origin landing after a click: fail closed, then navigate back recovers.
    const state2 = loadState()
    state2.clickRedirectUrl = "https://evil.example/after-click"
    saveState(state2)
    const snap4 = (await read({
      targetId: "workstation", action: "snapshot", handle: managed,
    })) as { snapshotId: number }
    expectCode(await rejectionOf(control({
      targetId: "workstation", action: "click", handle: managed, ref: "e1", snapshotId: snap4.snapshotId,
    })), "unsupported")
    expectCode(await rejectionOf(read({
      targetId: "workstation", action: "snapshot", handle: managed,
    })), "unsupported")
    const recovered = (await control({
      targetId: "workstation", action: "navigate", handle: managed, url: "https://app.example.com/back",
    })) as Record<string, unknown>
    expect(recovered.status).toBe("accepted")
    expect(recovered.origin).toBe("https://app.example.com")

    // Handoff continued, then a timing-out handoff surfaces as timeout.
    const handed = (await control({
      targetId: "workstation", action: "handoff", handle: managed, message: "Sign in, then continue",
    })) as Record<string, unknown>
    expect(handed.handoff).toBe("completed")
    const state3 = loadState()
    state3.handoffOutcome = "timeout"
    saveState(state3)
    expectCode(await rejectionOf(control({
      targetId: "workstation", action: "handoff", handle: managed, message: "Sign in, then continue",
    })), "timeout")
    const state4 = loadState()
    state4.handoffOutcome = "continued"
    saveState(state4)

    // Close during a waiting handoff bypasses the tab lock instead of
    // queueing behind the 90s user wait (real-extension smoke finding).
    const second = (await control({
      targetId: "workstation", action: "open", url: "https://app.example.com/second",
    })) as { handle: string }
    const delayState = loadState()
    delayState.handoffDelayMs = 4000
    saveState(delayState)
    const handoffPromise = control({
      targetId: "workstation", action: "handoff", handle: second.handle, message: "wait",
    }).then(() => "settled", () => "settled")
    await new Promise((resolve) => setTimeout(resolve, 300))
    const closedSecond = (await Promise.race([
      control({ targetId: "workstation", action: "close", handle: second.handle }),
      new Promise((_resolve, reject) => setTimeout(() => reject(new Error("close during handoff timed out")), 5000)),
    ])) as { closed: boolean }
    expect(closedSecond.closed).toBe(true)
    expect(loadState().tabs.some((tab) => tab.url === "https://app.example.com/second")).toBe(false)
    await handoffPromise
    const resetDelay = loadState()
    resetDelay.handoffDelayMs = 0
    saveState(resetDelay)

    // Screenshot flows through the same handle.
    const shot = (await read({
      targetId: "workstation", action: "screenshot", handle: managed,
    })) as { image: { mimeType: string } }
    expect(shot.image.mimeType).toBe("image/png")

    // Close removes the managed tab upstream and stale-dates the handle.
    const closed = (await control({
      targetId: "workstation", action: "close", handle: managed,
    })) as Record<string, unknown>
    expect(closed.closed).toBe(true)
    expect(loadState().tabs.some((tab) => tab.url === "https://app.example.com/back")).toBe(false)
    expectCode(await rejectionOf(read({
      targetId: "workstation", action: "snapshot", handle: managed,
    })), "unavailable")

    // The companion never spoke to forbidden upstream surfaces.
    const finalState = loadState()
    expect(finalState.forbiddenCalls).toBe(0)
    expect(finalState.calls.execute ?? 0).toBe(0)
    expect(finalState.calls.eval ?? 0).toBe(0)
    expect(finalState.calls.network ?? 0).toBe(0)
  }, 30_000)

  it("wrong token and browser-origin requests are refused by the companion", async () => {
    const previous = process.env[TOKEN_ENV]
    process.env[TOKEN_ENV] = "wrong-token-value"
    expectCode(await rejectionOf(read({ targetId: "workstation", action: "list" })), "unavailable")
    process.env[TOKEN_ENV] = previous ?? TOKEN

    const noAuth = await fetch(`http://127.0.0.1:${port}/v1/browser`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "list", principal: "key:x", allowedOrigins: ["https://example.com"] }),
    })
    expect(noAuth.status).toBe(401)

    const withOrigin = await fetch(`http://127.0.0.1:${port}/v1/browser`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${TOKEN}`,
        origin: "https://evil.example",
      },
      body: JSON.stringify({ action: "list", principal: "key:x", allowedOrigins: ["https://example.com"] }),
    })
    expect(withOrigin.status).toBe(403)
  }, 30_000)
})
