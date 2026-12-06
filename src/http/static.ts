import { readFile, stat } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import { extname, normalize, sep } from "node:path"
import { fileURLToPath } from "node:url"

const WEB_ROOT = fileURLToPath(new URL("../web/", import.meta.url))

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
}

function resolve(pathname: string): string | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return null
  }
  if (decoded.includes("\0")) return null
  const clean = normalize(decoded).replace(/^(\.\.[/\\])+/, "")
  const relative = clean.replace(/^[/\\]+/, "") || "index.html"
  if (relative.split(/[/\\]/).includes("..")) return null
  const full = `${WEB_ROOT}${relative.split(sep).join("/")}`
  return full.startsWith(WEB_ROOT) ? full : null
}

async function read(path: string): Promise<Buffer | null> {
  try {
    const info = await stat(path)
    if (!info.isFile()) return null
    return await readFile(path)
  } catch {
    return null
  }
}

/**
 * Serve the dashboard from `src/web`. Unknown paths without an extension fall
 * back to index.html so a deep link still boots the app.
 */
export async function serveStatic(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string
): Promise<boolean> {
  if (req.method !== "GET" && req.method !== "HEAD") return false
  const target = resolve(pathname)
  if (!target) return false

  let body = await read(target)
  let file = target
  if (!body) {
    // API paths are never SPA routes: let them fall through to the JSON 404
    // instead of answering an agent or script with dashboard HTML.
    if (/^\/(api|mcp|v1)(\/|$)/.test(pathname)) return false
    if (extname(pathname)) return false
    file = `${WEB_ROOT}index.html`
    body = await read(file)
    if (!body) return false
  }

  const headers: Record<string, string> = {
    "content-type": MIME[extname(file)] ?? "application/octet-stream",
    "x-content-type-options": "nosniff",
  }
  if (file.endsWith(".html")) {
    headers["cache-control"] = "no-store"
    // script-src stays strict. style-src needs 'unsafe-inline' because Radix
    // (popover/sheet positioning) and Motion/Bklit set element style attributes
    // at runtime; React writes style props into the same attribute. CSP treats
    // both inline <style> and style="" as inline style, so there is no stricter
    // option that still lets those libraries position their layers.
    headers["content-security-policy"] =
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
  } else if (/\/assets\/.+-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/.test(file)) {
    // Vite fingerprints files under /assets/. They can be cached forever.
    headers["cache-control"] = "public, max-age=31536000, immutable"
  } else {
    headers["cache-control"] = "no-cache"
  }
  res.writeHead(200, headers)
  if (req.method === "HEAD") res.end()
  else res.end(body)
  return true
}

export const webRoot = WEB_ROOT
