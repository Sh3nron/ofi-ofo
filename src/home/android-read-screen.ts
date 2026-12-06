import { randomUUID } from "node:crypto"
import type {
  AdbDevice,
  ExecResult,
  ToolContext,
  ToolDefinition,
} from "../types.ts"
import { GATEWAY_MAX_RESULT_BYTES } from "../protocol.ts"
import { schema, str, stringProperty } from "../tools/validate.ts"
import { HomeToolError, requireHome, requireTarget } from "./contract.ts"
import type { HomeTarget } from "./contract.ts"

/**
 * Bounded limits for a UIAutomator dump. A dump is device-controlled data,
 * so every dimension that could turn it into unbounded work or output is
 * capped before parsing, and again when the public result is built.
 */
// Sized so a maximally labelled 500-node dump (two 500-character labels
// per node, plus ordinary UIAutomator attributes) still reaches the
// output trimming below instead of being rejected at read-back.
const MAX_XML_BYTES = 1024 * 1024
const MAX_ELEMENTS = 2_000
const MAX_DEPTH = 128
const MAX_ATTRIBUTE_LENGTH = 16_384
const MAX_LABEL_LENGTH = 500
const MAX_OUTPUT_NODES = 500
const MAX_CLASS_LENGTH = 200
const MAX_PACKAGE_LENGTH = 128
const MAX_SERIAL_LENGTH = 256
const MAX_COORDINATE = 100_000
/**
 * Serialized-result budget: three quarters of the gateway's 256 KiB
 * result limit, so the envelope the executor measures always fits
 * comfortably, with headroom to spare. Enforced by trimming nodes from
 * the tail (see fitNodesWithinResultBudget), never by failing the read.
 */
const MAX_RESULT_BYTES = Math.floor(GATEWAY_MAX_RESULT_BYTES * 0.75)

const WARNING =
  "Sensitive information visible on the selected phone's current screen may " +
  "be included in this result. Password and editable-field values are " +
  "omitted; handle all other screen text as private."

const CLASS_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)*$/
const PACKAGE_PATTERN = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/
const BOUNDS_PATTERN = /^\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]$/

interface ScreenBounds {
  left: number
  top: number
  right: number
  bottom: number
}

interface ScreenNode {
  text?: string
  contentDescription?: string
  className?: string
  bounds?: ScreenBounds
  clickable?: boolean
  checked?: boolean
  selected?: boolean
  enabled?: boolean
  password?: true
  editable?: true
}

interface XmlElement {
  name: string
  attributes: Map<string, string>
  children: XmlElement[]
}

function malformed(): HomeToolError {
  // Deliberately generic: dump contents can be sensitive and must never be
  // echoed back through an error message.
  return new HomeToolError(
    "unavailable",
    "The device returned a screen dump that could not be read.",
  )
}

function tooLarge(): HomeToolError {
  return new HomeToolError(
    "too_large",
    "The device returned a screen dump above the size limit.",
  )
}

const PREDEFINED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
}

/**
 * Decode the five predefined XML entities and numeric character references
 * in a single pass. Single pass matters: `&amp;lt;` decodes to the literal
 * text `&lt;`, never to `<`. Unknown or malformed references are rejected,
 * as are references to surrogates, NUL and other characters XML forbids.
 */
function decodeEntities(value: string): string {
  let result = ""
  let cursor = 0
  for (;;) {
    const amp = value.indexOf("&", cursor)
    if (amp === -1) return result + value.slice(cursor)
    const semi = value.indexOf(";", amp + 1)
    if (semi === -1 || semi - amp > 16) throw malformed()
    const body = value.slice(amp + 1, semi)
    result += value.slice(cursor, amp)
    const predefined = PREDEFINED_ENTITIES[body]
    if (predefined !== undefined) {
      result += predefined
    } else if (body.startsWith("#")) {
      let codePoint: number
      if (body[1] === "x" || body[1] === "X") {
        const digits = body.slice(2)
        if (!/^[0-9a-fA-F]+$/.test(digits)) throw malformed()
        codePoint = Number.parseInt(digits, 16)
      } else {
        const digits = body.slice(1)
        if (!/^[0-9]+$/.test(digits)) throw malformed()
        codePoint = Number.parseInt(digits, 10)
      }
      const allowed =
        codePoint === 0x9 ||
        codePoint === 0xa ||
        codePoint === 0xd ||
        (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
        (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
        (codePoint >= 0x10000 && codePoint <= 0x10ffff)
      if (!Number.isInteger(codePoint) || !allowed) throw malformed()
      result += String.fromCodePoint(codePoint)
    } else {
      throw malformed()
    }
    cursor = semi + 1
  }
}

/**
 * Minimal, iterative, bounded XML reader for a UIAutomator dump.
 *
 * Declarations other than comments and CDATA are rejected when reached by
 * the scanner, before any of their content is acted on. In particular a
 * DOCTYPE is always rejected, so there is no internal DTD subset and no
 * entity-declaration expansion (no XXE / billion-laughs surface) at all;
 * the only entities decoded are the predefined and numeric ones above.
 */
function parseWindowDump(xml: string): XmlElement {
  let pos = xml.charCodeAt(0) === 0xfeff ? 1 : 0
  const start = pos
  let root: XmlElement | null = null
  const stack: XmlElement[] = []
  let elementCount = 0

  const isWhitespace = (ch: string) =>
    ch === " " || ch === "\t" || ch === "\n" || ch === "\r"
  const isNameStart = (ch: string) =>
    (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_"
  const isNameChar = (ch: string) =>
    isNameStart(ch) || (ch >= "0" && ch <= "9") || ch === "." || ch === "-" || ch === ":"

  function readName(): string {
    if (pos >= xml.length || !isNameStart(xml[pos]!)) throw malformed()
    const nameStart = pos
    pos += 1
    while (pos < xml.length && isNameChar(xml[pos]!)) pos += 1
    return xml.slice(nameStart, pos)
  }

  function skipWhitespace(): number {
    let skipped = 0
    while (pos < xml.length && isWhitespace(xml[pos]!)) {
      pos += 1
      skipped += 1
    }
    return skipped
  }

  while (pos < xml.length) {
    if (xml[pos] !== "<") {
      const next = xml.indexOf("<", pos)
      const end = next === -1 ? xml.length : next
      const raw = xml.slice(pos, end)
      if (raw.includes("]]>")) throw malformed()
      const text = decodeEntities(raw)
      if (stack.length === 0 && text.trim() !== "") throw malformed()
      pos = end
      continue
    }

    if (xml.startsWith("<!--", pos)) {
      const end = xml.indexOf("-->", pos + 4)
      if (end === -1) throw malformed()
      if (xml.slice(pos + 4, end).includes("--")) throw malformed()
      pos = end + 3
      continue
    }

    if (xml.startsWith("<![CDATA[", pos)) {
      const end = xml.indexOf("]]>", pos + 9)
      if (end === -1) throw malformed()
      if (stack.length === 0 && xml.slice(pos + 9, end).trim() !== "") {
        throw malformed()
      }
      pos = end + 3
      continue
    }

    if (xml.startsWith("<!", pos)) {
      // DOCTYPE, ENTITY, ATTLIST and every other declaration: rejected.
      throw malformed()
    }

    if (xml.startsWith("<?", pos)) {
      // Only the XML declaration, as the very first token, is accepted.
      const after = xml[pos + 5]
      const boundary =
        after === undefined || isWhitespace(after) || after === "?"
      if (pos !== start || stack.length > 0 || root !== null ||
          !xml.startsWith("<?xml", pos) || !boundary) {
        throw malformed()
      }
      const end = xml.indexOf("?>", pos + 2)
      if (end === -1) throw malformed()
      pos = end + 2
      continue
    }

    if (xml.startsWith("</", pos)) {
      pos += 2
      const name = readName()
      skipWhitespace()
      if (xml[pos] !== ">") throw malformed()
      pos += 1
      const open = stack.pop()
      if (!open || open.name !== name) throw malformed()
      continue
    }

    // Opening or self-closing tag.
    pos += 1
    const name = readName()
    const attributes = new Map<string, string>()
    let selfClosing = false
    for (;;) {
      const skipped = skipWhitespace()
      if (pos >= xml.length) throw malformed()
      if (xml.startsWith("/>", pos)) {
        selfClosing = true
        pos += 2
        break
      }
      if (xml[pos] === ">") {
        pos += 1
        break
      }
      if (skipped === 0) throw malformed()
      const attrName = readName()
      if (attributes.has(attrName)) throw malformed()
      skipWhitespace()
      if (xml[pos] !== "=") throw malformed()
      pos += 1
      skipWhitespace()
      const quote = xml[pos]
      if (quote !== '"' && quote !== "'") throw malformed()
      const valueStart = pos + 1
      const valueEnd = xml.indexOf(quote, valueStart)
      if (valueEnd === -1) throw malformed()
      const rawValue = xml.slice(valueStart, valueEnd)
      if (rawValue.includes("<")) throw malformed()
      if (rawValue.length > MAX_ATTRIBUTE_LENGTH) throw malformed()
      attributes.set(attrName, decodeEntities(rawValue))
      pos = valueEnd + 1
    }

    elementCount += 1
    if (elementCount > MAX_ELEMENTS) throw tooLarge()
    if (stack.length >= MAX_DEPTH) throw malformed()

    const element: XmlElement = { name, attributes, children: [] }
    if (stack.length === 0) {
      if (root !== null) throw malformed()
      root = element
    } else {
      stack[stack.length - 1]!.children.push(element)
    }
    if (!selfClosing) stack.push(element)
  }

  if (stack.length > 0 || root === null) throw malformed()
  return root
}

/** All `<node>` elements in document (pre-order) order, iteratively. */
function collectNodes(root: XmlElement): XmlElement[] {
  const nodes: XmlElement[] = []
  const pending: XmlElement[] = [root]
  while (pending.length > 0) {
    const element = pending.pop()!
    if (element.name === "node") nodes.push(element)
    for (let i = element.children.length - 1; i >= 0; i -= 1) {
      pending.push(element.children[i]!)
    }
  }
  return nodes
}

function parseBoolean(value: string | undefined): boolean | undefined {
  if (value === "true") return true
  if (value === "false") return false
  return undefined
}

function boundedLabel(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return Array.from(trimmed).slice(0, MAX_LABEL_LENGTH).join("")
}

function parseBounds(value: string | undefined): ScreenBounds | undefined {
  if (value === undefined) return undefined
  const match = BOUNDS_PATTERN.exec(value.trim())
  if (!match) return undefined
  const [left, top, right, bottom] = match.slice(1).map((part) => Number(part))
  const values = [left, top, right, bottom] as const
  if (
    values.some(
      (entry) => !Number.isInteger(entry) || Math.abs(entry) > MAX_COORDINATE,
    ) ||
    right! < left! ||
    bottom! < top!
  ) {
    return undefined
  }
  return { left: left!, top: top!, right: right!, bottom: bottom! }
}

function isEditableClass(className: string | undefined): boolean {
  if (!className) return false
  const simpleName = className.slice(className.lastIndexOf(".") + 1)
  // Suffix match also covers AppCompat/Material subclasses such as
  // AppCompatEditText; over-matching only filters more, never less.
  return simpleName.endsWith("EditText") || simpleName.endsWith("AutoCompleteTextView")
}

/**
 * Reduce one dump `<node>` to its public shape. Password fields and other
 * editable inputs keep their class, bounds and flags but never their text
 * or content description: a value the user typed into the selected phone
 * is not this tool's to forward, whatever the field is labelled.
 */
function toScreenNode(element: XmlElement): ScreenNode {
  const attrs = element.attributes
  const rawClass = attrs.get("class")
  const className =
    rawClass !== undefined &&
    rawClass.length <= MAX_CLASS_LENGTH &&
    CLASS_PATTERN.test(rawClass.trim())
      ? rawClass.trim()
      : undefined
  const password = parseBoolean(attrs.get("password")) === true
  const editable =
    parseBoolean(attrs.get("editable")) === true || isEditableClass(className)
  const sensitive = password || editable

  const node: ScreenNode = {}
  if (!sensitive) {
    const text = boundedLabel(attrs.get("text"))
    if (text !== undefined) node.text = text
    const contentDescription = boundedLabel(attrs.get("content-desc"))
    if (contentDescription !== undefined) {
      node.contentDescription = contentDescription
    }
  }
  if (className !== undefined) node.className = className
  const bounds = parseBounds(attrs.get("bounds"))
  if (bounds !== undefined) node.bounds = bounds
  const clickable = parseBoolean(attrs.get("clickable"))
  if (clickable !== undefined) node.clickable = clickable
  const checked = parseBoolean(attrs.get("checked"))
  if (checked !== undefined) node.checked = checked
  const selected = parseBoolean(attrs.get("selected"))
  if (selected !== undefined) node.selected = selected
  const enabled = parseBoolean(attrs.get("enabled"))
  if (enabled !== undefined) node.enabled = enabled
  if (password) node.password = true
  if (editable) node.editable = true
  return node
}

function rotationOf(root: XmlElement): number | undefined {
  if (root.name !== "hierarchy") return undefined
  const raw = root.attributes.get("rotation")
  return raw !== undefined && /^[0-3]$/.test(raw.trim())
    ? Number(raw.trim())
    : undefined
}

function packageOf(nodes: XmlElement[]): string | undefined {
  for (const node of nodes) {
    const raw = node.attributes.get("package")?.trim()
    if (raw && raw.length <= MAX_PACKAGE_LENGTH && PACKAGE_PATTERN.test(raw)) {
      return raw
    }
  }
  return undefined
}

function serializedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8")
}

/**
 * Trim the node list, keeping a document-order prefix, until the whole
 * result serializes within MAX_RESULT_BYTES. Node and label caps alone
 * cannot promise that: 500 nodes carrying two 500-character labels each
 * serialize far past the gateway's 256 KiB result limit. The per-node
 * JSON sizes sum exactly to the array's contribution (plus commas), and
 * the caller re-measures the assembled result as a defensive check.
 */
function fitNodesWithinResultBudget(
  nodes: ScreenNode[],
  baseBytes: number,
): { nodes: ScreenNode[]; trimmed: boolean } {
  const fitted = [...nodes]
  const nodeBytes = fitted.map((node) => serializedBytes(node))
  let totalBytes =
    baseBytes +
    nodeBytes.reduce((sum, bytes) => sum + bytes, 0) +
    Math.max(0, nodeBytes.length - 1)
  let trimmed = false
  while (fitted.length > 0 && totalBytes > MAX_RESULT_BYTES) {
    const removedBytes = nodeBytes.pop()!
    fitted.pop()
    totalBytes -= removedBytes + (fitted.length > 0 ? 1 : 0)
    trimmed = true
  }
  return { nodes: fitted, trimmed }
}

/**
 * Resolve the paired serial for a configured Android target.
 *
 * The serial is read only from the gateway's configured device list in
 * `ctx.devices`, matched by the target's configured device id. Nothing the
 * caller supplied is consulted, the serial is never returned to the
 * caller, and a device record that merely matches by serial text is not
 * accepted in place of the configured id.
 */
function resolveSerial(
  ctx: ToolContext,
  target: Extract<HomeTarget, { kind: "android" }>,
): string {
  let device: AdbDevice | undefined
  try {
    device = ctx.devices
      ?.adbDevices()
      .find((entry) => entry.id === target.deviceId)
  } catch {
    device = undefined
  }
  if (!device) {
    try {
      const fallback = ctx.devices?.adbDevice(target.deviceId)
      if (fallback && fallback.id === target.deviceId) device = fallback
    } catch {
      device = undefined
    }
  }
  const serial = device?.serial?.trim() ?? ""
  if (
    !device ||
    !serial ||
    serial.length > MAX_SERIAL_LENGTH ||
    serial.startsWith("-") ||
    /[\s\u0000-\u001f\u007f]/.test(serial)
  ) {
    throw new HomeToolError(
      "unavailable",
      "That Android target is not paired.",
    )
  }
  return serial
}

function assertAdbOk(result: ExecResult, failureMessage: string): void {
  if (result.timedOut) {
    throw new HomeToolError("timeout", "The Android screen dump timed out.")
  }
  if (result.code === 127) {
    throw new HomeToolError(
      "unavailable",
      "ADB is not installed on the gateway.",
    )
  }
  if (result.code !== 0) {
    throw new HomeToolError("offline", failureMessage)
  }
}

/**
 * Read the current screen of one configured Android phone via a single
 * bounded UIAutomator dump.
 *
 * The caller supplies only the scoped target id. The paired serial behind
 * that target is resolved from `ctx.devices`; the gateway then runs a
 * fixed set of ADB operations with a unique, gateway-chosen temporary
 * file on the phone, reads that file back under a byte cap, and removes
 * it. No caller-supplied device, serial, command, arguments or shell text
 * is ever used, and nothing is tapped, typed, launched or changed beyond
 * creating and removing that one dump file.
 */
export const tool: ToolDefinition = {
  name: "android_read_screen",
  title: "Read the phone screen",
  description:
    "Read the current screen of a configured Android phone as a flattened list of UI nodes. " +
    "Pass the targetId of an Android target granted for this tool; the result is " +
    "{ targetId, capturedAt, warning, screen, nodes, truncated }, where each node carries " +
    "its text label and content description, class, bounds, clickable, checked, selected " +
    "and enabled state. The node list is cut short (with truncated set) rather than ever " +
    "exceeding the gateway's result-size limit. " +
    "There is no app allowlist: whatever app is in the foreground of the selected phone is " +
    "what gets read, and text visible on that screen (messages, notifications and account " +
    "details included) may be sensitive — the result carries a warning to that effect. " +
    "Password and editable-field values are always omitted. This tool only dumps the " +
    "current hierarchy with a fixed UIAutomator capture; it never taps, types, launches " +
    "an app or runs caller-supplied ADB commands, arguments or shell text.",
  effect: "read",
  tags: ["android"],
  inputSchema: schema(
    {
      targetId: stringProperty(
        "Id of the configured Android target to read, granted for android_read_screen.",
        { minLength: 1, maxLength: 200 }
      ),
    },
    ["targetId"]
  ),
  async run(ctx, input) {
    const home = requireHome(ctx.home)
    const targetId = str(input, "targetId", { min: 1, max: 200 })
    const target = requireTarget(home, targetId, "android")
    const serial = resolveSerial(ctx, target)

    // Unique, gateway-chosen dump file: fixed prefix, random suffix, no
    // caller influence, so concurrent reads never share or guess a path.
    // It lives under /data/local/tmp — the shell-owned temporary directory
    // on stock Android builds — rather than shared /sdcard storage, so no
    // other app can read the dump while it exists. Stock uiautomator
    // accepts an arbitrary destination path and writes it from the shell
    // process, and /data/local/tmp is writable by that process.
    const remotePath = `/data/local/tmp/ofi-android-window-dump-${randomUUID()}.xml`
    const adbArgs = (args: string[]) => ["-s", serial, ...args]

    let xml: string
    try {
      let dump: ExecResult
      try {
        dump = await ctx.exec(
          "adb",
          adbArgs(["shell", "uiautomator", "dump", remotePath]),
          { timeoutMs: 15_000, maxBytes: 64 * 1024 },
        )
      } catch {
        throw new HomeToolError(
          "unavailable",
          "The Android screen dump could not be started.",
        )
      }
      assertAdbOk(dump, "The paired Android device did not return a screen dump.")

      let cat: ExecResult
      try {
        cat = await ctx.exec(
          "adb",
          adbArgs(["exec-out", "cat", remotePath]),
          { timeoutMs: 15_000, maxBytes: MAX_XML_BYTES + 1 },
        )
      } catch {
        throw new HomeToolError(
          "unavailable",
          "The Android screen dump could not be read.",
        )
      }
      assertAdbOk(cat, "The paired Android device did not return a screen dump.")
      if (new TextEncoder().encode(cat.stdout).byteLength > MAX_XML_BYTES) {
        throw tooLarge()
      }
      xml = cat.stdout
    } finally {
      // Best-effort removal of the temporary dump, whatever happened
      // above. Its result — success, failure, even a thrown executor —
      // never changes the outcome reported to the caller.
      try {
        await ctx.exec(
          "adb",
          adbArgs(["shell", "rm", "-f", remotePath]),
          { timeoutMs: 5_000, maxBytes: 4096 },
        )
      } catch {
        // Nothing useful can be done about a failed cleanup here.
      }
    }

    const root = parseWindowDump(xml!)
    const nodeElements = collectNodes(root)
    const allNodes = nodeElements
      .slice(0, MAX_OUTPUT_NODES)
      .map(toScreenNode)

    const screen: { package?: string; rotation?: number } = {}
    const pkg = packageOf(nodeElements)
    if (pkg !== undefined) screen.package = pkg
    const rotation = rotationOf(root)
    if (rotation !== undefined) screen.rotation = rotation

    const capturedAt = ctx.now()
    // Size the envelope with an empty node list, then keep only the
    // document-order prefix of nodes that fits the serialized-result
    // budget. `truncated: false` is the wider spelling, so the estimate
    // stays conservative when trimming flips it to `true`.
    const baseBytes = serializedBytes({
      targetId,
      capturedAt,
      warning: WARNING,
      screen,
      nodes: [],
      truncated: false,
    })
    const fitted = fitNodesWithinResultBudget(allNodes, baseBytes)
    const result = {
      targetId,
      capturedAt,
      warning: WARNING,
      screen,
      nodes: fitted.nodes,
      truncated: nodeElements.length > MAX_OUTPUT_NODES || fitted.trimmed,
    }
    // Defensive re-measure of the assembled result: the estimate above
    // is exact, but the budget is a hard promise to the gateway limit.
    while (
      result.nodes.length > 0 &&
      serializedBytes(result) > MAX_RESULT_BYTES
    ) {
      result.nodes.pop()
      result.truncated = true
    }
    return result
  },
}
