import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  HomeToolError,
  type HomeTarget,
} from "./contract.ts"
import {
  WORKSPACE_ARTIFACT_TTL_MS,
  WORKSPACE_MAX_ARTIFACT_BYTES,
  WORKSPACE_REQUEST_TTL_MS,
  WORKSPACE_UPLOAD_CHUNK_MAX_BYTES,
  WorkspaceApprovalDeniedError,
  createWorkspaceService,
  type ScopedWorkspaceAccess,
  type WorkspaceService,
} from "./workspace.ts"

const KEY1 = "key:key-one"
const KEY2 = "key:key-two"
const ADMIN = "session:admin-one"
const ADMIN2 = "session:admin-two"

interface Harness {
  dir: string
  mountedRoot: string
  targets: HomeTarget[]
  service: WorkspaceService
  setNow(value: number): void
  advance(ms: number): void
  setAuthorized(allowed: boolean): void
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()?.()
  }
})

async function makeHarness(
  options: {
    maxArtifactBytes?: number
    uploadChunkMaxBytes?: number
    requestTtlMs?: number
    artifactTtlMs?: number
    maxPendingPerPrincipal?: number
    maxBytesPerPrincipal?: number
  } = {}
): Promise<Harness> {
  const dir = await mkdtemp(path.join(tmpdir(), "ofi-workspace-test-"))
  const mountedRoot = path.join(dir, "mounted")
  await mkdir(path.join(mountedRoot, "docs"), { recursive: true })
  let now = 1_700_000_000_000
  let authorized = true
  const targets: HomeTarget[] = [
    {
      id: "desk-files",
      name: "Desk Files",
      room: "Office",
      kind: "workspace",
      root: mountedRoot,
    },
    { id: "vault-files", name: "Vault Files", room: "Office", kind: "workspace" },
    {
      id: "front-door",
      name: "Front Door",
      room: "Entrance",
      kind: "camera",
      entityId: "camera.front_door",
    },
  ]
  const service = createWorkspaceService({
    rootDir: path.join(dir, "workspace-store"),
    now: () => now,
    getTargets: () => targets,
    authorizeApproval: () => authorized,
    maxArtifactBytes: options.maxArtifactBytes ?? 64,
    uploadChunkMaxBytes: options.uploadChunkMaxBytes ?? 8,
    requestTtlMs: options.requestTtlMs ?? 10_000,
    artifactTtlMs: options.artifactTtlMs ?? 20_000,
    maxPendingPerPrincipal: options.maxPendingPerPrincipal ?? 20,
    ...(options.maxBytesPerPrincipal
      ? { maxBytesPerPrincipal: options.maxBytesPerPrincipal }
      : {}),
  })
  cleanups.push(async () => {
    await service.close().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  })
  return {
    dir,
    mountedRoot,
    targets,
    service,
    setNow(value: number) {
      now = value
    },
    advance(ms: number) {
      now += ms
    },
    setAuthorized(allowed: boolean) {
      authorized = allowed
    },
  }
}

function access(h: Harness, principal: string, targets: readonly HomeTarget[] = h.targets): ScopedWorkspaceAccess {
  return h.service.forPrincipal(principal, targets)
}

async function expectCode(
  promise: Promise<unknown>,
  code: HomeToolError["code"]
): Promise<HomeToolError> {
  const error: unknown = await promise.then(
    () => null,
    (caught: unknown) => caught
  )
  expect(error).toBeInstanceOf(HomeToolError)
  expect((error as HomeToolError).code).toBe(code)
  return error as HomeToolError
}


async function pickWaiting(
  access: ScopedWorkspaceAccess,
  targetId: string,
  message: string
): Promise<{ requestId: string; status: "waiting" }> {
  const result = await access.pick(targetId, message)
  if (!("status" in result) || result.status !== "waiting") {
    throw new Error("expected a waiting pick result")
  }
  return result
}

describe("workspace service defaults", () => {
  it("caps stored artifacts at about 16 MiB, uploads at smaller chunks, and expires records", () => {
    expect(WORKSPACE_MAX_ARTIFACT_BYTES).toBe(16 * 1024 * 1024)
    expect(WORKSPACE_UPLOAD_CHUNK_MAX_BYTES).toBe(256 * 1024)
    expect(WORKSPACE_UPLOAD_CHUNK_MAX_BYTES).toBeLessThan(WORKSPACE_MAX_ARTIFACT_BYTES)
    expect(WORKSPACE_REQUEST_TTL_MS).toBe(24 * 60 * 60_000)
    expect(WORKSPACE_ARTIFACT_TTL_MS).toBe(24 * 60 * 60_000)
  })
})

describe("workspace publish / open / readChunk isolation", () => {
  it("round-trips a published artifact only for its principal and target", async () => {
    const h = await makeHarness()
    const mine = access(h, KEY1)
    const other = access(h, KEY2)

    const artifact = await mine.publish(
      "desk-files",
      "notes.txt",
      new TextEncoder().encode("hello workspace")
    )
    expect(artifact).toEqual({
      artifactId: expect.stringMatching(/^art_/),
      name: "notes.txt",
      size: 15,
    })

    const opened = await mine.open("desk-files", artifact.artifactId, 64)
    expect(opened.name).toBe("notes.txt")
    expect(opened.bytes.toString()).toBe("hello workspace")

    const chunk = await mine.readChunk("desk-files", artifact.artifactId, 6, 5)
    expect(chunk.bytes.toString()).toBe("works")
    expect(chunk.nextOffset).toBe(11)
    expect(chunk.size).toBe(15)

    // Another principal, and the same principal under another target, get
    // the same generic answer as for a missing artifact.
    const errOther = await expectCode(
      other.open("desk-files", artifact.artifactId, 64),
      "unavailable"
    )
    const errTarget = await expectCode(
      mine.open("vault-files", artifact.artifactId, 64),
      "unavailable"
    )
    const errMissing = await expectCode(
      mine.open("desk-files", "art_00000000-0000-0000-0000-000000000000", 64),
      "unavailable"
    )
    expect(errOther.message).toBe(errMissing.message)
    expect(errTarget.message).toBe(errMissing.message)
  })

  it("rejects targets outside the caller's scoped set and non-workspace targets", async () => {
    const h = await makeHarness()
    const vaultOnly = access(h, KEY1, [h.targets[1]])
    await expectCode(
      vaultOnly.publish("desk-files", "x.txt", new Uint8Array([1])),
      "unavailable"
    )
    const full = access(h, KEY1)
    const err = await expectCode(
      full.publish("front-door", "x.txt", new Uint8Array([1])),
      "unavailable"
    )
    expect(err.message).toBe("That target is not available.")
    await expectCode(
      full.publish("missing-target", "x.txt", new Uint8Array([1])),
      "unavailable"
    )
  })

  it("enforces name, size and read bounds", async () => {
    const h = await makeHarness({ maxArtifactBytes: 10 })
    const mine = access(h, KEY1)
    await expectCode(
      mine.publish("desk-files", "../evil.txt", new Uint8Array([1])),
      "invalid"
    )
    await expectCode(
      mine.publish("desk-files", "sub/evil.txt", new Uint8Array([1])),
      "invalid"
    )
    await expectCode(
      mine.publish("desk-files", "big.txt", new Uint8Array(11)),
      "too_large"
    )
    const ok = await mine.publish("desk-files", "fit.txt", new Uint8Array(10))
    await expectCode(mine.open("desk-files", ok.artifactId, 0), "invalid")
    await expectCode(mine.open("desk-files", ok.artifactId, 11), "invalid")
    await expectCode(
      mine.readChunk("desk-files", ok.artifactId, -1, 4),
      "invalid"
    )
    await expectCode(
      mine.readChunk("desk-files", ok.artifactId, 0, 0),
      "invalid"
    )
    await expectCode(
      mine.readChunk("desk-files", ok.artifactId, 11, 4),
      "invalid"
    )
    const atEnd = await mine.readChunk("desk-files", ok.artifactId, 10, 4)
    expect(atEnd.bytes).toHaveLength(0)
    expect(atEnd.nextOffset).toBe(10)
  })

  it("enforces a per-principal storage bound", async () => {
    const h = await makeHarness({
      maxArtifactBytes: 64,
      maxBytesPerPrincipal: 8,
    })
    const mine = access(h, KEY1)
    await mine.publish("desk-files", "a.bin", new Uint8Array(8))
    await expectCode(
      mine.publish("desk-files", "b.bin", new Uint8Array(1)),
      "too_large"
    )
  })

  it("persists stored artifacts across a service restart on the same directory", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ofi-workspace-persist-"))
    cleanups.push(async () => {
      await rm(dir, { recursive: true, force: true })
    })
    const targets: HomeTarget[] = [
      { id: "desk-files", name: "Desk", room: "Office", kind: "workspace" },
    ]
    const first = createWorkspaceService({ rootDir: dir, getTargets: () => targets })
    const artifact = await first
      .forPrincipal(KEY1, targets)
      .publish("desk-files", "keep.txt", new TextEncoder().encode("kept"))
    await first.close()

    const second = createWorkspaceService({ rootDir: dir, getTargets: () => targets })
    cleanups.push(async () => {
      await second.close().catch(() => {})
    })
    const opened = await second
      .forPrincipal(KEY1, targets)
      .open("desk-files", artifact.artifactId, 16)
    expect(opened.bytes.toString()).toBe("kept")
  })

  it("expires artifacts so their ids stop resolving", async () => {
    const h = await makeHarness({ artifactTtlMs: 1_000 })
    const mine = access(h, KEY1)
    const artifact = await mine.publish(
      "desk-files",
      "soon.txt",
      new TextEncoder().encode("gone soon")
    )
    h.advance(1_001)
    await expectCode(
      mine.open("desk-files", artifact.artifactId, 16),
      "unavailable"
    )
    await expectFileGone(path.join(h.dir, "workspace-store", "artifacts", `${artifact.artifactId}.bin`))
  })
})

async function expectFileGone(file: string): Promise<void> {
  await expect(readFile(file)).rejects.toThrow()
}

describe("workspace pick queue", () => {
  it("de-duplicates the same principal, target and message", async () => {
    const h = await makeHarness()
    const mine = access(h, KEY1)
    const other = access(h, KEY2)

    const first = await pickWaiting(mine, "desk-files", "Please pick the invoice.")
    const again = await mine.pick("desk-files", "Please pick the invoice.")
    expect(again).toEqual(first)

    const differentMessage = await pickWaiting(mine, "desk-files", "Please pick the permit.")
    expect(differentMessage.requestId).not.toBe(first.requestId)
    const otherCaller = await pickWaiting(other, "desk-files", "Please pick the invoice.")
    expect(otherCaller.requestId).not.toBe(first.requestId)

    const listed = await h.service.listRequests()
    expect(listed).toHaveLength(3)
    expect(listed[0]).toMatchObject({
      targetId: "desk-files",
      message: "Please pick the invoice.",
      principal: KEY1,
      status: "waiting",
    })
  })

  it("bounds the pending queue per principal", async () => {
    const h = await makeHarness({ maxPendingPerPrincipal: 2 })
    const mine = access(h, KEY1)
    await mine.pick("desk-files", "One.")
    await mine.pick("desk-files", "Two.")
    // Re-submitting an existing request is still allowed.
    expect((await pickWaiting(mine, "desk-files", "One.")).status).toBe("waiting")
    await expectCode(mine.pick("desk-files", "Three."), "too_large")
    // Another principal has its own allowance.
    expect((await pickWaiting(access(h, KEY2), "desk-files", "Three.")).status).toBe(
      "waiting"
    )
  })

  it("rejects overlong or control-character messages in the service itself", async () => {
    const h = await makeHarness()
    const mine = access(h, KEY1)
    await expectCode(mine.pick("desk-files", "x".repeat(301)), "invalid")
    await expectCode(mine.pick("desk-files", "line\nbreak"), "invalid")
    await expectCode(mine.pick("desk-files", "   "), "invalid")
  })

  it("expires waiting requests and then opens a fresh one", async () => {
    const h = await makeHarness({ requestTtlMs: 1_000 })
    const mine = access(h, KEY1)
    const first = await pickWaiting(mine, "desk-files", "Please pick it.")
    h.advance(1_001)
    expect(await h.service.listRequests()).toEqual([])
    const second = await pickWaiting(mine, "desk-files", "Please pick it.")
    expect(second.requestId).not.toBe(first.requestId)
  })
})

async function uploadText(
  h: Harness,
  text: string,
  opts: { requestId?: string; targetId?: string; name?: string; owner?: string } = {}
): Promise<{ artifactId: string; name: string; size: number }> {
  const upload = await h.service.createUpload(opts.owner ?? ADMIN, {
    ...(opts.requestId ? { requestId: opts.requestId } : {}),
    ...(opts.targetId ? { targetId: opts.targetId } : {}),
  })
  const bytes = new TextEncoder().encode(text)
  let offset = 0
  while (offset < bytes.byteLength) {
    const chunk = bytes.subarray(offset, offset + upload.chunkMaxBytes)
    const result = await h.service.appendUploadChunk(
      upload.uploadId,
      opts.owner ?? ADMIN,
      offset,
      chunk
    )
    offset = result.offset
  }
  return h.service.completeUpload(
    upload.uploadId,
    opts.owner ?? ADMIN,
    opts.name ?? "uploaded.txt"
  )
}

describe("workspace chunked uploads", () => {
  it("accepts only sequential chunks within the chunk bound", async () => {
    const h = await makeHarness({ uploadChunkMaxBytes: 4, maxArtifactBytes: 64 })
    const upload = await h.service.createUpload(ADMIN, { requestId: undefined, targetId: "desk-files" })
    expect(upload.chunkMaxBytes).toBe(4)

    await expectCode(
      h.service.appendUploadChunk(upload.uploadId, ADMIN, 4, new Uint8Array([1])),
      "invalid"
    )
    await expectCode(
      h.service.appendUploadChunk(upload.uploadId, ADMIN, 0, new Uint8Array(5)),
      "too_large"
    )
    await expectCode(
      h.service.appendUploadChunk(upload.uploadId, ADMIN2, 0, new Uint8Array([1])),
      "unavailable"
    )
    const first = await h.service.appendUploadChunk(
      upload.uploadId,
      ADMIN,
      0,
      new TextEncoder().encode("abcd")
    )
    expect(first).toEqual({ uploadId: upload.uploadId, offset: 4, size: 4 })

    await expectCode(
      h.service.completeUpload(upload.uploadId, ADMIN, "../evil.txt"),
      "invalid"
    )
    const artifact = await h.service.completeUpload(upload.uploadId, ADMIN, "done.txt")
    expect(artifact.size).toBe(4)

    const reopened = await access(h, ADMIN).open("desk-files", artifact.artifactId, 16)
    expect(reopened.bytes.toString()).toBe("abcd")
  })

  it("aborts an upload that would exceed the artifact cap and discards its staging file", async () => {
    const h = await makeHarness({ uploadChunkMaxBytes: 8, maxArtifactBytes: 10 })
    const upload = await h.service.createUpload(ADMIN, { targetId: "desk-files" })
    await h.service.appendUploadChunk(upload.uploadId, ADMIN, 0, new Uint8Array(8))
    await expectCode(
      h.service.appendUploadChunk(upload.uploadId, ADMIN, 8, new Uint8Array(3)),
      "too_large"
    )
    await expectCode(
      h.service.completeUpload(upload.uploadId, ADMIN, "big.bin"),
      "unavailable"
    )
    await expectFileGone(
      path.join(h.dir, "workspace-store", "uploads", `${upload.uploadId}.part`)
    )
  })
})

describe("workspace approvals", () => {
  it("approves with an uploaded artifact and transfers it to the requesting principal", async () => {
    const h = await makeHarness()
    const mine = access(h, KEY1)
    const waiting = await pickWaiting(mine, "desk-files", "Please pick the invoice.")
    expect(await mine.pick("desk-files", "Please pick the invoice.")).toEqual(waiting)

    const uploaded = await uploadText(h, "invoice-bytes", {
      requestId: waiting.requestId,
      name: "invoice.txt",
    })

    // Before approval the requesting key cannot read the admin's upload.
    await expectCode(
      mine.open("desk-files", uploaded.artifactId, 64),
      "unavailable"
    )

    const approved = await h.service.approveRequest(
      waiting.requestId,
      { artifactId: uploaded.artifactId },
      ADMIN
    )
    expect(approved).toEqual({
      requestId: waiting.requestId,
      status: "approved",
      targetId: "desk-files",
      artifactId: uploaded.artifactId,
      name: "invoice.txt",
      size: 13,
    })

    // The same pick now returns the approved artifact, and only the
    // requesting principal can read it.
    const picked = await mine.pick("desk-files", "Please pick the invoice.")
    expect(picked).toEqual(uploaded)
    const opened = await mine.open("desk-files", uploaded.artifactId, 64)
    expect(opened.bytes.toString()).toBe("invoice-bytes")
    await expectCode(
      access(h, KEY2).open("desk-files", uploaded.artifactId, 64),
      "unavailable"
    )
    expect(await h.service.listRequests()).toEqual([])
  })

  it("refuses approval by a non-session approver or with another admin's artifact", async () => {
    const h = await makeHarness()
    const mine = access(h, KEY1)
    const waiting = await pickWaiting(mine, "desk-files", "Please pick it.")
    const othersUpload = await uploadText(h, "not yours", {
      targetId: "desk-files",
      owner: ADMIN2,
      name: "other.txt",
    })

    await expectCode(
      h.service.approveRequest(waiting.requestId, { artifactId: othersUpload.artifactId }, KEY1),
      "unavailable"
    )
    await expectCode(
      h.service.approveRequest(waiting.requestId, { artifactId: othersUpload.artifactId }, ADMIN),
      "unavailable"
    )
    // The request is untouched by failed attempts.
    expect(await h.service.listRequests()).toHaveLength(1)
  })

  it("denies the request when the live recheck withdraws approval", async () => {
    const h = await makeHarness()
    const mine = access(h, KEY1)
    const waiting = await pickWaiting(mine, "desk-files", "Please pick it.")
    const uploaded = await uploadText(h, "data", { requestId: waiting.requestId })

    h.setAuthorized(false)
    const error = await h.service
      .approveRequest(waiting.requestId, { artifactId: uploaded.artifactId }, ADMIN)
      .then(
        () => null,
        (caught: unknown) => caught
      )
    expect(error).toBeInstanceOf(WorkspaceApprovalDeniedError)
    expect(await h.service.listRequests()).toEqual([])

    // A repeat pick opens a fresh request rather than reviving the denied one.
    h.setAuthorized(true)
    const fresh = await pickWaiting(mine, "desk-files", "Please pick it.")
    expect(fresh.requestId).not.toBe(waiting.requestId)
  })

  it("denies the request when the workspace target binding changed", async () => {
    const h = await makeHarness()
    const mine = access(h, KEY1)
    const waiting = await pickWaiting(mine, "desk-files", "Please pick it.")
    const uploaded = await uploadText(h, "data", { requestId: waiting.requestId })

    const desk = h.targets[0]
    if (desk.kind !== "workspace") throw new Error("bad fixture")
    h.targets[0] = { ...desk, root: path.join(h.dir, "elsewhere") }

    await expect(
      h.service.approveRequest(waiting.requestId, { artifactId: uploaded.artifactId }, ADMIN)
    ).rejects.toBeInstanceOf(WorkspaceApprovalDeniedError)
    expect(await h.service.listRequests()).toEqual([])
  })

  it("denies a request explicitly and treats decided requests as final", async () => {
    const h = await makeHarness()
    const mine = access(h, KEY1)
    const waiting = await pickWaiting(mine, "desk-files", "Please pick it.")
    const denied = await h.service.denyRequest(waiting.requestId, ADMIN)
    expect(denied).toEqual({
      requestId: waiting.requestId,
      status: "denied",
      targetId: "desk-files",
    })
    await expectCode(
      h.service.denyRequest(waiting.requestId, ADMIN),
      "invalid"
    )
    await expectCode(
      h.service.approveRequest(waiting.requestId, { relativePath: "docs/report.txt" }, ADMIN),
      "invalid"
    )
  })

  it("requires exactly one approval source", async () => {
    const h = await makeHarness()
    const mine = access(h, KEY1)
    const waiting = await pickWaiting(mine, "desk-files", "Please pick it.")
    await expectCode(h.service.approveRequest(waiting.requestId, {}, ADMIN), "invalid")
    await expectCode(
      h.service.approveRequest(
        waiting.requestId,
        { artifactId: "art_x", relativePath: "docs/report.txt" },
        ADMIN
      ),
      "invalid"
    )
    expect(await h.service.listRequests()).toHaveLength(1)
  })
})

describe("workspace mounted relative paths", () => {
  it("approves a relative path under the configured root and reads it by artifact id", async () => {
    const h = await makeHarness()
    await writeFile(path.join(h.mountedRoot, "docs", "report.txt"), "mounted report")
    const mine = access(h, KEY1)
    const waiting = await pickWaiting(mine, "desk-files", "Please pick the report.")

    const approved = await h.service.approveRequest(
      waiting.requestId,
      { relativePath: "docs/report.txt" },
      ADMIN
    )
    expect(approved.name).toBe("report.txt")
    expect(approved.size).toBe(14)

    const picked = await mine.pick("desk-files", "Please pick the report.")
    expect(picked).toMatchObject({ artifactId: approved.artifactId, name: "report.txt", size: 14 })
    const chunk = await mine.readChunk("desk-files", approved.artifactId, 8, 6)
    expect(chunk.bytes.toString()).toBe("report")
  })

  it("refuses symlink escapes for direct and approved mounted reads", async () => {
    const h = await makeHarness()
    await writeFile(path.join(h.dir, "outside-secret.txt"), "outside")
    await symlink(path.join(h.dir, "outside-secret.txt"), path.join(h.mountedRoot, "link.txt"))
    await mkdir(path.join(h.mountedRoot, "realdir"))
    await symlink(h.dir, path.join(h.mountedRoot, "dirlink"))
    const mine = access(h, KEY1)

    await expectCode(mine.open("desk-files", "link.txt", 16), "unavailable")
    await expectCode(
      mine.open("desk-files", "dirlink/outside-secret.txt", 16),
      "unavailable"
    )
    await expectCode(mine.open("desk-files", "../outside-secret.txt", 16), "invalid")
    await expectCode(mine.open("desk-files", "/etc/hostname", 16), "invalid")

    const waiting = await pickWaiting(mine, "desk-files", "Please pick it.")
    await expectCode(
      h.service.approveRequest(waiting.requestId, { relativePath: "link.txt" }, ADMIN),
      "unavailable"
    )
    // A failed path approval leaves the request waiting for a valid pick.
    expect(await h.service.listRequests()).toHaveLength(1)
  })

  it("stops reading a path artifact if the file is swapped for a symlink after approval", async () => {
    const h = await makeHarness()
    const file = path.join(h.mountedRoot, "docs", "swap.txt")
    await writeFile(file, "original")
    const mine = access(h, KEY1)
    const waiting = await pickWaiting(mine, "desk-files", "Please pick it.")
    const approved = await h.service.approveRequest(
      waiting.requestId,
      { relativePath: "docs/swap.txt" },
      ADMIN
    )

    await rm(file)
    await writeFile(path.join(h.dir, "outside-secret.txt"), "outside")
    await symlink(path.join(h.dir, "outside-secret.txt"), file)

    await expectCode(
      mine.readChunk("desk-files", approved.artifactId, 0, 8),
      "unavailable"
    )
  })

  it("reads relative paths directly only under a target with a root", async () => {
    const h = await makeHarness()
    await writeFile(path.join(h.mountedRoot, "docs", "direct.txt"), "direct bytes")
    const mine = access(h, KEY1)
    const opened = await mine.open("desk-files", "docs/direct.txt", 64)
    expect(opened.name).toBe("direct.txt")
    expect(opened.bytes.toString()).toBe("direct bytes")

    await expectCode(mine.open("vault-files", "docs/direct.txt", 64), "invalid")
    await expectCode(mine.open("desk-files", "docs/missing.txt", 64), "unavailable")
  })
})
