import { mkdtemp, mkdir, readFile, readdir, rm, symlink, truncate, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { ToolContext } from "../types.ts"
import { ToolInputError } from "../tools/validate.ts"
import type { HomeTarget } from "./contract.ts"
import { tool } from "./local-restore-file.ts"
import { createWorkspaceService, type WorkspaceService } from "./workspace.ts"

const PRINCIPAL = "key:restore"
const INPUT = {
  targetId: "backup",
  snapshot: "2025-12-05",
  file: "docs/report.txt",
}
const LIST = { targetId: INPUT.targetId, action: "list_snapshots" }

describe("local_restore_file", () => {
  let dir: string
  let root: string
  let source: string
  let index: string
  let store: string
  let target: HomeTarget
  let service: WorkspaceService

  function context(targets: HomeTarget[] = [target], principal = PRINCIPAL): ToolContext {
    return {
      home: { targets, workspace: service.forPrincipal(principal, targets) },
    } as unknown as ToolContext
  }

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "ofi-restore-test-"))
    root = path.join(dir, "backup")
    source = path.join(root, "snapshots", INPUT.snapshot, INPUT.file)
    index = path.join(root, "snapshots", "index.json")
    store = path.join(dir, "workspace-store")
    await mkdir(path.dirname(source), { recursive: true })
    await writeFile(source, "old version")
    target = { id: INPUT.targetId, name: "Backup", room: "Office", kind: "workspace", root }
    service = createWorkspaceService({ rootDir: store, getTargets: () => [target] })
  })

  afterEach(async () => {
    await service?.close()
    await rm(dir, { recursive: true, force: true })
  })

  it("publishes a new private artifact on each restore and never overwrites the original or backup", async () => {
    const original = path.join(dir, INPUT.file)
    await mkdir(path.dirname(original))
    await writeFile(original, "current version")

    const ctx = context()
    const [first, second] = await Promise.all([
      tool.run(ctx, INPUT),
      tool.run(ctx, INPUT),
    ]) as Array<{ artifactId: string }>
    expect(first).toEqual({
      targetId: INPUT.targetId,
      snapshot: INPUT.snapshot,
      status: "published",
      artifactId: expect.stringMatching(/^art_/),
      name: "report.txt",
      size: 11,
    })
    expect(second.artifactId).not.toBe(first.artifactId)
    for (const { artifactId } of [first, second]) {
      const artifact = await ctx.home!.workspace!.open(INPUT.targetId, artifactId, 100)
      expect(artifact.bytes.toString()).toBe("old version")
    }
    await expect(
      context([target], "key:someone-else").home!.workspace!.open(INPUT.targetId, first.artifactId, 100)
    ).rejects.toMatchObject({ code: "unavailable" })
    expect(await readFile(original, "utf8")).toBe("current version")
    expect(await readFile(source, "utf8")).toBe("old version")
  })

  it("reports a missing file or snapshot without falling back or publishing", async () => {
    const ctx = context()
    for (const input of [
      { ...INPUT, file: "docs/missing.txt" },
      { ...INPUT, snapshot: "does-not-exist" },
    ]) {
      await expect(tool.run(ctx, input)).rejects.toMatchObject({
        code: "unavailable",
        message: "The file in the named snapshot was not found or could not be read.",
      })
    }
    expect(await readdir(path.join(store, "artifacts"))).toEqual([])
  })

  it("rejects ungranted workspaces, sources outside a snapshot and symlinks", async () => {
    const link = path.join(path.dirname(source), "link.txt")
    await symlink(source, link)
    await expect(tool.run(context([]), INPUT)).rejects.toMatchObject({ code: "unavailable" })
    for (const file of [
      "/etc/passwd", "C:/file.txt", "\\\\host\\share", "../report.txt", "docs/./report.txt",
      "docs//report.txt", "docs/", `docs/${"x".repeat(256)}`, "x".repeat(901),
    ]) {
      await expect(tool.run(context(), { ...INPUT, file })).rejects.toBeInstanceOf(ToolInputError)
    }
    for (const snapshot of ["../another", "/absolute", " padded", "index.json", "x".repeat(65)]) {
      await expect(tool.run(context(), { ...INPUT, snapshot })).rejects.toBeInstanceOf(ToolInputError)
    }
    await expect(tool.run(context(), { ...INPUT, destination: source })).rejects.toBeInstanceOf(ToolInputError)
    await expect(tool.run(context(), { ...INPUT, file: "docs/link.txt" })).rejects.toMatchObject({
      code: "unavailable",
    })
    expect(await readdir(path.join(store, "artifacts"))).toEqual([])
  })

  it("rejects an oversized file instead of publishing the prefix", async () => {
    const maxBytes = 8 * 1024 * 1024
    await truncate(source, maxBytes + 1)
    await expect(tool.run(context(), INPUT)).rejects.toMatchObject({ code: "too_large" })
    expect(await readdir(path.join(store, "artifacts"))).toEqual([])
    await truncate(source, maxBytes)
    await expect(tool.run(context(), INPUT)).resolves.toMatchObject({ size: maxBytes })
    await truncate(source, 0)
    await expect(tool.run(context(), INPUT)).resolves.toMatchObject({ size: 0 })
  })

  it("lists only names declared in the bounded optional inventory", async () => {
    const ctx = context()
    await expect(tool.run(ctx, LIST)).rejects.toMatchObject({ code: "unavailable" })
    await writeFile(index, JSON.stringify([INPUT.snapshot, "older-snapshot"]))
    await expect(tool.run(ctx, LIST)).resolves.toEqual({
      targetId: INPUT.targetId,
      snapshots: [INPUT.snapshot, "older-snapshot"],
    })
    await expect(tool.run(ctx, { ...LIST, file: INPUT.file })).rejects.toBeInstanceOf(ToolInputError)
    for (const names of [
      ["../outside"], ["duplicate", "duplicate"], Array.from({ length: 101 }, (_, i) => `s-${i}`),
    ]) {
      await writeFile(index, JSON.stringify(names))
      await expect(tool.run(ctx, LIST)).rejects.toMatchObject({ code: "invalid" })
    }
    await truncate(index, 8193)
    await expect(tool.run(ctx, LIST)).rejects.toMatchObject({ code: "too_large" })
    expect(await readdir(path.join(store, "artifacts"))).toEqual([])
  })
})
