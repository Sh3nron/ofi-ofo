import { describe, expect, it } from "vitest"
import type { ToolContext } from "../types.ts"
import { ToolInputError } from "./validate.ts"
import { assertHttpHeaders, assertHttpUrl, tools } from "./http.ts"

function httpTool() {
  const tool = tools.find((candidate) => candidate.name === "http_request")
  if (!tool) throw new Error("http_request is not registered")
  return tool
}

interface CapturedCall {
  url: unknown
  init: RequestInit | undefined
}

function ctxWithFetch(
  respond: (call: CapturedCall) => Promise<Response>,
  calls: CapturedCall[] = []
): { ctx: ToolContext; calls: CapturedCall[] } {
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const call: CapturedCall = { url: input, init }
    calls.push(call)
    return respond(call)
  }) as unknown as typeof fetch
  return {
    ctx: { fetch: fetchImpl } as unknown as ToolContext,
    calls,
  }
}

function sentHeaders(call: CapturedCall): Record<string, string> {
  return (call.init?.headers ?? {}) as Record<string, string>
}

describe("assertHttpUrl", () => {
  it("accepts http and https URLs, including private LAN addresses", () => {
    expect(assertHttpUrl("https://example.com/a?b=1").hostname).toBe(
      "example.com"
    )
    expect(assertHttpUrl("http://192.168.1.1:8080/admin").port).toBe("8080")
    expect(assertHttpUrl("http://printer.local/status").hostname).toBe(
      "printer.local"
    )
    expect(assertHttpUrl("http://10.0.0.5/").hostname).toBe("10.0.0.5")
  })

  it("rejects non-http schemes and unparseable URLs", () => {
    expect(() => assertHttpUrl("ftp://example.com/file")).toThrow(
      ToolInputError
    )
    expect(() => assertHttpUrl("file:///etc/hosts")).toThrow(ToolInputError)
    expect(() => assertHttpUrl("ws://example.com/socket")).toThrow(
      ToolInputError
    )
    expect(() => assertHttpUrl("not a url")).toThrow(ToolInputError)
    expect(() => assertHttpUrl("")).toThrow(ToolInputError)
  })

  it("rejects credentials and port 0", () => {
    expect(() => assertHttpUrl("https://user:pass@example.com/")).toThrow(
      ToolInputError
    )
    expect(() => assertHttpUrl("https://user@example.com/")).toThrow(
      ToolInputError
    )
    expect(() => assertHttpUrl("http://127.0.0.1:0/")).toThrow(ToolInputError)
  })

  it("rejects cloud metadata hosts", () => {
    expect(() =>
      assertHttpUrl("http://169.254.169.254/latest/meta-data/")
    ).toThrow(ToolInputError)
    expect(() => assertHttpUrl("https://169.254.169.254/")).toThrow(
      ToolInputError
    )
    expect(() => assertHttpUrl("http://metadata.google.internal/")).toThrow(
      ToolInputError
    )
    expect(() =>
      assertHttpUrl("http://metadata.google.internal./computeMetadata/v1/")
    ).toThrow(ToolInputError)
    expect(() => assertHttpUrl("http://METADATA.GOOGLE.INTERNAL/")).toThrow(
      ToolInputError
    )
  })

  it("rejects URLs longer than 2000 characters", () => {
    const long = `http://example.com/${"a".repeat(2000)}`
    expect(long.length).toBeGreaterThan(2000)
    expect(() => assertHttpUrl(long)).toThrow(ToolInputError)
  })
})

describe("assertHttpHeaders", () => {
  it("accepts ordinary headers and an absent value", () => {
    expect(assertHttpHeaders(undefined)).toEqual({})
    expect(assertHttpHeaders(null)).toEqual({})
    expect(
      assertHttpHeaders({ accept: "text/html", "x-token": "abc" })
    ).toEqual({ accept: "text/html", "x-token": "abc" })
  })

  it("rejects too many headers, bad names and bad values", () => {
    const many: Record<string, string> = {}
    for (let index = 0; index < 31; index += 1) {
      many[`x-header-${index}`] = "v"
    }
    expect(() => assertHttpHeaders(many)).toThrow(ToolInputError)
    expect(() => assertHttpHeaders({ "bad name": "v" })).toThrow(ToolInputError)
    expect(() => assertHttpHeaders({ bad_name: "v" })).toThrow(ToolInputError)
    expect(() => assertHttpHeaders({ "": "v" })).toThrow(ToolInputError)
    expect(() => assertHttpHeaders({ "x-a": "v".repeat(1001) })).toThrow(
      ToolInputError
    )
    expect(() => assertHttpHeaders({ "x-a": 42 })).toThrow(ToolInputError)
    expect(() => assertHttpHeaders({ "x-a": "one\r\ntwo" })).toThrow(
      ToolInputError
    )
  })

  it("rejects more than 4000 total header characters", () => {
    const big: Record<string, string> = {}
    for (let index = 0; index < 5; index += 1) {
      big[`x-header-${index}`] = "v".repeat(1000)
    }
    expect(() => assertHttpHeaders(big)).toThrow(ToolInputError)
  })
})

describe("http_request tool", () => {
  it("defaults to GET, sets accept, and returns status and body", async () => {
    const { ctx, calls } = ctxWithFetch(
      async () =>
        new Response("hello", {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        })
    )
    const result = (await httpTool().run(ctx, {
      url: "http://192.168.1.1/status",
    })) as {
      status: number
      ok: boolean
      headers: Record<string, string>
      body: string
      truncated: boolean
    }
    expect(result).toEqual({
      status: 200,
      ok: true,
      headers: { "content-type": "text/plain; charset=utf-8" },
      body: "hello",
      truncated: false,
    })
    expect(calls).toHaveLength(1)
    expect(String(calls[0].url)).toBe("http://192.168.1.1/status")
    expect(calls[0].init?.method).toBe("GET")
    expect(sentHeaders(calls[0]).accept).toBe(
      "application/json, text/plain, */*"
    )
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal)
    expect(
      Object.keys(sentHeaders(calls[0])).some(
        (name) => name.toLowerCase() === "cookie"
      )
    ).toBe(false)
  })

  it("keeps a caller-provided accept header and forwards caller cookies", async () => {
    const { ctx, calls } = ctxWithFetch(
      async () => new Response("{}", { status: 200 })
    )
    await httpTool().run(ctx, {
      url: "http://printer.local/api",
      method: "POST",
      headers: { Accept: "application/xml", Cookie: "session=abc" },
      body: "{}",
    })
    const headers = sentHeaders(calls[0])
    expect(headers.Accept).toBe("application/xml")
    expect(headers.accept).toBeUndefined()
    expect(headers.Cookie).toBe("session=abc")
    expect(calls[0].init?.method).toBe("POST")
    expect(calls[0].init?.body).toBe("{}")
  })

  it("returns error statuses instead of throwing", async () => {
    const { ctx } = ctxWithFetch(
      async () => new Response("nope", { status: 404 })
    )
    const result = (await httpTool().run(ctx, {
      url: "http://example.com/missing",
    })) as { status: number; ok: boolean; body: string }
    expect(result.status).toBe(404)
    expect(result.ok).toBe(false)
    expect(result.body).toBe("nope")
  })

  it("truncates the body at maxBytes", async () => {
    const { ctx } = ctxWithFetch(
      async () => new Response("hello world", { status: 200 })
    )
    const result = (await httpTool().run(ctx, {
      url: "http://example.com/big",
      maxBytes: 5,
    })) as { body: string; truncated: boolean }
    expect(result.body).toBe("hello")
    expect(result.truncated).toBe(true)
  })

  it("caps maxBytes at 262144", async () => {
    const { ctx } = ctxWithFetch(
      async () => new Response("x".repeat(300000), { status: 200 })
    )
    const result = (await httpTool().run(ctx, {
      url: "http://example.com/huge",
      maxBytes: 999999999,
    })) as { body: string; truncated: boolean }
    expect(result.body).toHaveLength(262144)
    expect(result.truncated).toBe(true)
  })

  it("omits the body for HEAD", async () => {
    const { ctx, calls } = ctxWithFetch(
      async () => new Response("ignored", { status: 200 })
    )
    const result = (await httpTool().run(ctx, {
      url: "http://example.com/",
      method: "HEAD",
    })) as { body: string; truncated: boolean }
    expect(result.body).toBe("")
    expect(result.truncated).toBe(false)
    expect(calls[0].init?.method).toBe("HEAD")
    expect(calls[0].init?.body).toBeUndefined()
  })

  it("rejects a body on GET without calling fetch", async () => {
    const { ctx, calls } = ctxWithFetch(
      async () => new Response("ok", { status: 200 })
    )
    await expect(
      httpTool().run(ctx, { url: "http://example.com/", body: "payload" })
    ).rejects.toThrow(ToolInputError)
    expect(calls).toHaveLength(0)
  })

  it("rejects blocked URLs and bad headers without calling fetch", async () => {
    const { ctx, calls } = ctxWithFetch(
      async () => new Response("ok", { status: 200 })
    )
    await expect(
      httpTool().run(ctx, { url: "http://169.254.169.254/latest/" })
    ).rejects.toThrow(ToolInputError)
    await expect(
      httpTool().run(ctx, {
        url: "http://example.com/",
        headers: { bad_name: "v" },
      })
    ).rejects.toThrow(ToolInputError)
    await expect(
      httpTool().run(ctx, {
        url: "http://example.com/",
        method: "TELEPORT",
      })
    ).rejects.toThrow(ToolInputError)
    expect(calls).toHaveLength(0)
  })

  it("propagates network errors from fetch", async () => {
    const { ctx } = ctxWithFetch(async () => {
      throw new Error("connect ECONNREFUSED 192.168.1.1:80")
    })
    await expect(
      httpTool().run(ctx, { url: "http://192.168.1.1/" })
    ).rejects.toThrow("ECONNREFUSED")
  })

  it("is classified as a write tool because it can change device state", () => {
    const tool = httpTool()
    expect(tool.effect).toBe("write")
    expect(tool.tags).toEqual(["system", "http"])
    const schema = tool.inputSchema as {
      additionalProperties?: unknown
      properties?: Record<string, { enum?: string[] }>
      required?: string[]
    }
    expect(schema.additionalProperties).toBe(false)
    expect(schema.required).toEqual(["url"])
    expect(schema.properties?.method?.enum).toEqual([
      "GET",
      "HEAD",
      "POST",
      "PUT",
      "PATCH",
      "DELETE",
    ])
  })
})
