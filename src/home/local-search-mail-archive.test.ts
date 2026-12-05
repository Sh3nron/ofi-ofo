import { describe, expect, it, vi } from "vitest"
import type { ToolContext } from "../types.ts"
import type { HomeTarget, WorkspaceAccess } from "./contract.ts"
import {
  MAIL_ARCHIVE_DEADLINE_MS,
  MAIL_ARCHIVE_MAX_BYTES,
  MAIL_ARCHIVE_MAX_RESULT_BYTES,
  tool,
} from "./local-search-mail-archive.ts"

const target: HomeTarget = { id: "desk", name: "Desk", room: "Office", kind: "workspace" }
const artifact = "art_00000000-0000-0000-0000-000000000001"
const envelope = "From fake@example.test Thu Jan  4 09:00:00 2024"
const args = { targetId: "desk", file: artifact, query: "test" }

function mail(headers: string[], body: string, eol = "\n"): string {
  return [envelope, ...headers, "", body, ""].join(eol)
}

function harness(archive: string | Buffer, targets: HomeTarget[] = [target]) {
  const bytes = Buffer.isBuffer(archive) ? archive : Buffer.from(archive)
  const open = vi.fn<WorkspaceAccess["open"]>(async (_target, _file, maxBytes) => ({
    name: "fixture.mbox",
    bytes: bytes.subarray(0, maxBytes),
  }))
  const ctx: ToolContext = {
    devices: {
      adbDevices: vi.fn(),
      adbDevice: vi.fn(),
      homeAssistant: vi.fn(),
      status: vi.fn(),
    },
    exec: vi.fn(),
    fetch: vi.fn(),
    now: vi.fn(() => 0),
    home: {
      targets,
      ha: { state: vi.fn(), service: vi.fn(), snapshot: vi.fn() },
      captureAndroid: vi.fn(),
      events: vi.fn(),
      workspace: { open, publish: vi.fn(), pick: vi.fn() },
    },
  }
  return { ctx, open }
}

describe("local_search_mail_archive", () => {
  it("combines literal body text, folded sender and inclusive/exclusive UTC dates", async () => {
    const archive = mail([
      "From: =?UTF-8?Q?T=C3=A9st?=",
      " <fake@example.test>",
      "Subject: =?UTF-8?B?Q2Fmw6k=?=",
      "Date: Wed, 3 Jan 2024 23:30:00 -0200",
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: quoted-printable",
    ], `${"filler ".repeat(100)}Current=20[Te=\r\nst]. \t<script>=1B`, "\r\n") +
      mail(["From: fake@example.test", "Date: Fri, 5 Jan 2024 00:00:00 +0000"], "[test]")
    const { ctx, open } = harness(archive)
    const result = await tool.run(ctx, {
      ...args, query: "[test]", sender: "TÉST", since: "2024-01-04", until: "2024-01-05",
    })
    expect(result).toMatchObject({
      scannedMessages: 2,
      incomplete: false,
      matches: [{
        subject: "Café",
        from: "Tést ‹fake@example.test›",
        date: "2024-01-04T01:30:00.000Z",
        snippet: expect.stringContaining("Current [Test]. ‹script›"),
      }],
    })
    expect(open).toHaveBeenCalledExactlyOnceWith("desk", artifact, MAIL_ARCHIVE_MAX_BYTES + 1)
    expect(ctx.fetch).not.toHaveBeenCalled()
    expect(ctx.exec).not.toHaveBeenCalled()
    expect(ctx.home!.workspace!.publish).not.toHaveBeenCalled()
  })

  it("finds inline MIME plain text without searching HTML, filenames, attachments or preambles", async () => {
    const archive = mail(["Subject: Test digest", 'Content-Type: multipart/mixed; boundary="outer.+?"'], [
      "preamble-secret",
      "--outer.+?",
      'Content-Type: multipart/alternative; boundary="inner"',
      "",
      "--inner",
      "Content-Type: text/html",
      "",
      '<img src="https://example.test/html-secret">',
      "--inner",
      "Content-Type: text/plain",
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from("test report\nCurrent state").toString("base64"),
      "--inner--",
      "--outer.+?",
      "Content-Type: text/plain",
      "Content-Disposition: attachment",
      "",
      "attachment-secret",
      `>${envelope}`,
      "--outer.+?",
      "Content-Type: text/plain; name*=UTF-8''file.txt",
      "",
      "named-secret",
      "--outer.+?",
      "Content-Type: text/plain",
      "Content-Disposition: inline; filename*0=inline.txt",
      "",
      "inline-file-secret",
      "--outer.+?--",
      "epilogue-secret",
    ].join("\n"))
    const { ctx } = harness(archive)
    const result = await tool.run(ctx, { ...args, query: "test report", file: "exports/test.mbox" })
    expect(result).toMatchObject({
      incomplete: false,
      scannedMessages: 1,
      matches: [{ snippet: "test report Current state" }],
    })
    expect(await tool.run(ctx, { ...args, query: "secret" })).toMatchObject({ matches: [] })
    expect(ctx.fetch).not.toHaveBeenCalled()
  })

  it("reports unsupported and invalid text encodings without returning undecoded data", async () => {
    const archive = mail([
      "Subject: Test metadata",
      "Content-Type: text/plain; charset=unknown",
    ], "secret1") + mail([
      "Subject: Test metadata",
      "Content-Transfer-Encoding: x-unknown",
    ], "secret2") + mail([
      "Subject: Test metadata",
      "Content-Transfer-Encoding: base64",
    ], "aW52YWxpZA==bad-stuff") +
      mail(["Subject: =?unknown?Q?secret3?=", "From: fake@example.test"], "test body") +
      mail(["Subject: Test escaped From line"], `>${envelope}`)
    const { ctx } = harness(archive)
    const result = await tool.run(ctx, args)
    expect(result).toMatchObject({
      incomplete: true,
      truncated: false,
      matches: [
        { snippet: null },
        { snippet: null },
        { snippet: null },
        { subject: null, snippet: "test body" },
        { snippet: envelope.replace("Jan  4", "Jan 4") },
      ],
    })
    expect(JSON.stringify(result)).not.toMatch(/secret|aW52YWxpZA/)
  })

  it("does not search provisional parts of an unclosed multipart message", async () => {
    const archive = mail(["Subject: Test metadata", "Content-Type: multipart/mixed; boundary=missing"], [
      "--missing",
      "Content-Type: text/plain",
      "",
      "provisional text",
      "--missing",
      "Content-Type: text/plain",
      "",
      "unclosed part",
    ].join("\n"))
    const { ctx } = harness(archive)
    expect(await tool.run(ctx, args)).toMatchObject({ incomplete: true, matches: [{ snippet: null }] })
    expect(await tool.run(ctx, { ...args, query: "provisional text" })).toMatchObject({ matches: [] })
  })

  it("skips invalid dates, handles HTML-only header matches, and stops on length-framed records", async () => {
    const archive = mail([
      "Subject: Test invalid date",
      "Date: 31 Feb 2024 00:00:00 +0000",
    ], "wrong day") + mail([
      "Subject: Test HTML only",
      "Date: 4 Jan 2024 00:00:00 GMT",
      "Content-Type: text/html",
    ], "<p>hidden body</p>") + mail([
      "Subject: Test length",
      "Content-Length: 999",
    ], mail(["Subject: Test attachment masquerading as a message"], "embedded body"))
    const { ctx } = harness(archive)
    expect(await tool.run(ctx, { ...args, since: "2024-01-04" })).toMatchObject({
      incomplete: true,
      truncated: true,
      warnings: [expect.stringContaining("Date header"), expect.stringContaining("Content-Length")],
      matches: [{ subject: "Test HTML only", snippet: null }],
    })
  })

  it("rejects denied targets, off-scope selectors, unsupported input and invalid filters", async () => {
    const { ctx, open } = harness("Subject: standalone EML\n\nunsupported")
    for (const patch of [
      { targetId: "unknown" },
      { file: "/tmp/private.mbox" },
      { file: "x/../private.mbox" },
      { file: "https://example.test/mail.mbox" },
      { file: "Maildir" },
      { file: ".config/credentials" },
      { host: "imap.example.test" },
      { until: "2024-02-30" },
      { since: "2024-02-01", until: "2024-02-01" },
      { query: null },
      { limit: "2" },
    ]) {
      await expect(tool.run(ctx, { ...args, ...patch })).rejects.toThrow()
    }
    expect(open).not.toHaveBeenCalled()
    await expect(tool.run(ctx, args)).rejects.toMatchObject({ code: "unsupported" })
    open.mockRejectedValueOnce(new Error("private path /tmp/mail.mbox"))
    await expect(tool.run(ctx, args)).rejects.toThrow("That mail archive is not available.")
  })

  it("bounds archive bytes, match count and serialized JSON independently", async () => {
    const first = mail(["Subject: Test valid"], "short")
    const partial = mail(["Subject: Test partial"], "x".repeat(MAIL_ARCHIVE_MAX_BYTES))
    const { ctx } = harness(first + partial)
    expect(await tool.run(ctx, args)).toMatchObject({
      truncated: true,
      scannedMessages: 1,
      matches: [{ subject: "Test valid" }],
    })

    const large = mail(["Subject: Test " + "🗺".repeat(200), "From: " + "界".repeat(300),
      "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: 8bit"], "🗺".repeat(200))
    const fixture = harness(large.repeat(110))
    expect(await tool.run(fixture.ctx, { ...args, limit: 1 })).toMatchObject({
      truncated: true,
      scannedMessages: 2,
      matches: [{ messageNumber: 1 }],
    })
    const result = await tool.run(fixture.ctx, { ...args, limit: 100 })
    expect(result).toMatchObject({
      truncated: true,
      incomplete: true,
      warnings: [expect.stringContaining("result limit"), expect.stringContaining("serialized result")],
    })
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(MAIL_ARCHIVE_MAX_RESULT_BYTES)
  })

  it("returns only verified matches when the scan deadline is reached", async () => {
    const first = mail(["Subject: Test valid"], "short")
    const { ctx } = harness(first.repeat(10))
    let checks = 0
    vi.mocked(ctx.now).mockImplementation(() => ++checks < 6 ? 0 : MAIL_ARCHIVE_DEADLINE_MS)
    expect(await tool.run(ctx, args)).toMatchObject({
      timedOut: true,
      incomplete: true,
      truncated: true,
      matches: [{ messageNumber: 1 }],
    })
  })

  it("times out waiting for the workspace", async () => {
    vi.useFakeTimers()
    try {
      const { ctx, open } = harness("")
      open.mockReturnValueOnce(new Promise(() => {}))
      const rejected = expect(tool.run(ctx, args)).rejects.toMatchObject({ code: "timeout" })
      await vi.advanceTimersByTimeAsync(MAIL_ARCHIVE_DEADLINE_MS)
      await rejected
    } finally {
      vi.useRealTimers()
    }
  })
})
