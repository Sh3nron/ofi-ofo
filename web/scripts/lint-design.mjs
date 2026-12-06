#!/usr/bin/env node
/**
 * Design-system guard for feature code. Tokens live in src/styles; features
 * must not introduce raw colors or arbitrary Tailwind color values. They also
 * must not hand-restyle shared components with inline visual styles.
 *
 * Usage: npm --prefix web run lint:design
 * Exit 1 with file:line findings; exit 0 when features/ is clean (or absent).
 */
import { readdir, readFile } from "node:fs/promises"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = fileURLToPath(new URL("../", import.meta.url))
const FEATURES = join(ROOT, "src", "features")
const EXTENSIONS = new Set([".ts", ".tsx", ".css", ".js", ".jsx"])
const SKIP_DIRS = new Set(["node_modules", "dist", ".vite"])

const rawColor =
  /(?<![\w-])(?:#[0-9a-fA-F]{3,8}\b|(?:rgb|rgba|hsl|hsla|oklch|oklab|lab|lch|color)\(\s*[^)\n]*\))/g
const arbitraryColor =
  /-\[[^\]\n]*(?:#[0-9a-fA-F]{3,8}\b|(?:rgb|rgba|hsl|hsla|oklch|oklab|lab|lch|color)\()/g
const inlineVisualStyle = /\bstyle=\{\{/g

async function walk(directory) {
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch (error) {
    if (error && error.code === "ENOENT") return []
    throw error
  }
  const files = []
  for (const entry of entries) {
    if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue
    const full = join(directory, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await walk(full)))
    } else if (EXTENSIONS.has(entry.name.slice(entry.name.lastIndexOf(".")))) {
      files.push(full)
    }
  }
  return files
}

function lineAndColumn(source, index) {
  const before = source.slice(0, index)
  const line = before.split("\n").length
  const column = index - before.lastIndexOf("\n")
  return { line, column }
}

const files = await walk(FEATURES)
const findings = []

for (const file of files) {
  const source = await readFile(file, "utf8")
  const lines = source.split("\n")
  const display = relative(ROOT, file)

  for (const [name, pattern] of [
    ["raw color literal", rawColor],
    ["arbitrary Tailwind color", arbitraryColor],
    ["inline visual style", inlineVisualStyle],
  ]) {
    pattern.lastIndex = 0
    for (const match of source.matchAll(pattern)) {
      const index = match.index ?? 0
      const { line, column } = lineAndColumn(source, index)
      findings.push({
        file: display,
        line,
        column,
        name,
        text: (lines[line - 1] ?? "").trim().slice(0, 140),
      })
    }
  }
}

if (files.length === 0) {
  console.log("lint:design — no feature folders yet; nothing to check.")
  process.exit(0)
}

if (findings.length > 0) {
  console.error("lint:design — feature code must use semantic design tokens only.\n")
  for (const finding of findings) {
    console.error(`  ${finding.file}:${finding.line}:${finding.column}  ${finding.name}`)
    console.error(`    ${finding.text}`)
  }
  console.error(
    "\nUse bg-surface, text-ink-2, border-line, text-brand, var(--chart-1)… " +
      "or add a variant to the shared component instead."
  )
  process.exit(1)
}

console.log(`lint:design — ${files.length} feature file(s) clean.`)
