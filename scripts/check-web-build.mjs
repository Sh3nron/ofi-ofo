#!/usr/bin/env node
/**
 * Fail when the committed dashboard in src/web does not match a fresh build.
 *
 * Installs and Docker run from source with no build step, so the built files
 * are committed. CI runs this script to catch a stale src/web. It builds into
 * a temp directory (never touching src/web) and compares every file byte for
 * byte. Vite output is deterministic, so identical input gives identical files.
 */
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = fileURLToPath(new URL("../", import.meta.url))
const COMMITTED = join(ROOT, "src", "web")

async function list(directory) {
  const files = new Map()
  async function walk(current) {
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch (error) {
      if (error?.code === "ENOENT") return
      throw error
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
      } else if (entry.isFile()) {
        files.set(relative(directory, full).split("\\").join("/"), full)
      }
    }
  }
  await walk(directory)
  return files
}

function describe(path) {
  return path.split("\\").join("/")
}

async function main() {
  try {
    await stat(join(COMMITTED, "index.html"))
  } catch {
    console.error(
      "src/web is missing a built dashboard: run npm run web:build and commit src/web"
    )
    process.exit(1)
  }

  const temp = await mkdtemp(join(tmpdir(), "ofo-web-build-"))
  try {
    const build = spawnSync(
      process.platform === "win32" ? "npm.cmd" : "npm",
      ["--prefix", "web", "run", "build"],
      {
        cwd: ROOT,
        env: { ...process.env, OFO_WEB_OUT_DIR: temp },
        stdio: "inherit",
      }
    )
    if (build.status !== 0) {
      console.error("web build failed; cannot verify src/web")
      process.exitCode = build.status ?? 1
      return
    }

    const expected = await list(temp)
    const actual = await list(COMMITTED)
    const missing = [...expected.keys()].filter((file) => !actual.has(file))
    const extra = [...actual.keys()].filter((file) => !expected.has(file))
    const changed = []
    for (const [file, expectedPath] of expected) {
      const actualPath = actual.get(file)
      if (!actualPath) continue
      const [a, b] = await Promise.all([
        readFile(expectedPath),
        readFile(actualPath),
      ])
      if (!a.equals(b)) changed.push(file)
    }

    if (missing.length + extra.length + changed.length > 0) {
      console.error("\nsrc/web is stale: run npm run web:build and commit src/web\n")
      for (const file of missing) {
        console.error(`  missing from src/web: ${describe(file)}`)
      }
      for (const file of extra) {
        console.error(`  not produced by the build: ${describe(file)}`)
      }
      for (const file of changed) {
        console.error(`  differs: ${describe(file)}`)
      }
      process.exitCode = 1
      return
    }

    console.log(`src/web matches the build (${expected.size} files).`)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

await main()
