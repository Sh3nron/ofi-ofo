import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ToolDefinition } from "../types.ts"
import { assertObject, schema, str, stringProperty, ToolInputError } from "../tools/validate.ts"
import { HomeToolError, requireHome, requireTarget } from "./contract.ts"

const PYTHON = "/usr/bin/python3"
const MAX_INPUT_BYTES = 16 * 1024 * 1024
const MAX_OUTPUT_BYTES = 64 * 1024
const TIMEOUT_MS = 10_000
const MAX_MATCHES = 10

// Use the standard library for the ZIP directory and a namespace-aware XML parser.
// Everything read by the script is either the staged EPUB or a member of that EPUB.
const SEARCH_EPUB = String.raw`
import io, json, re, stat, struct, sys, zipfile, zlib
from urllib.parse import unquote
from xml.parsers import expat
from xml.etree.ElementTree import TreeBuilder

MIB = 1024 * 1024
MAX_ENTRIES = 4096
MAX_XML = 2 * MIB
MAX_CHAPTERS = 80
MAX_SCAN_BYTES = 16 * MIB
CONTAINER = "{urn:oasis:names:tc:opendocument:xmlns:container}"
OPF = "{http://www.idpf.org/2007/opf}"
XHTML = "{http://www.w3.org/1999/xhtml}"
BLOCK = set("address article aside blockquote br dd div dl dt figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section table td th tr ul".split())
HEADINGS = {"h1", "h2", "h3", "h4", "h5", "h6"}
OMIT = {"script", "style", "template", "noscript", "iframe", "object", "audio", "video"}

class Invalid(Exception):
    pass

class TooLarge(Exception):
    pass

def check(condition):
    if not condition:
        raise Invalid()

def safe_segment(segment):
    return (segment not in ("", ".", "..") and
            not re.search(r"[/\\:\x00-\x1f\x7f-\x9f]", segment))

def member_path(value, base=""):
    # EPUB hrefs are URI paths; resolve dot segments within the archive only.
    check(value and not value.startswith("/") and not re.search(r"[?#\\\x00-\x1f\x7f-\x9f]", value))
    parts = base.split("/") if base else []
    for encoded in value.split("/"):
        check(not re.search(r"%(?![0-9a-fA-F]{2})", encoded))
        segment = unquote(encoded, errors="strict")
        if segment == "..":
            check(parts)
            parts.pop()
        elif segment != ".":
            check(safe_segment(segment))
            parts.append(segment)
    path = "/".join(parts)
    check(path and len(path) <= 400)
    return path

def central_directory(data):
    # Bound the actual entry count before ZipFile allocates its index.
    end = data.rfind(b"PK\x05\x06", max(0, len(data) - 65557))
    check(end >= 0 and end + 22 <= len(data))
    disk, central_disk, disk_count, count, size, start, comment = struct.unpack_from("<4H2IH", data, end + 4)
    check(disk == central_disk == 0 and disk_count == count and start + size == end and end + 22 + comment == len(data))
    if count > MAX_ENTRIES:
        raise TooLarge()
    offset = start
    for _ in range(count):
        check(offset + 46 <= end and data[offset:offset + 4] == b"PK\x01\x02")
        name_len, extra_len, comment_len, entry_disk = struct.unpack_from("<4H", data, offset + 28)
        sizes = struct.unpack_from("<2I", data, offset + 20)
        local_offset = struct.unpack_from("<I", data, offset + 42)[0]
        check(entry_disk == 0 and 0xffffffff not in (*sizes, local_offset))
        offset += 46 + name_len + extra_len + comment_len
    check(offset == end)
    return start, count

def directory(data):
    # Reject ambiguous paths and conflicting local headers. EPUB members
    # are never written to the filesystem.
    start, count = central_directory(data)
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        entries = archive.infolist()
        check(len(entries) == count and archive.start_dir == start)
    if sum(entry.file_size for entry in entries) > 128 * MIB:
        raise TooLarge()
    members = {}
    previous_end = 0
    for entry in sorted(entries, key=lambda entry: entry.header_offset):
        name = entry.orig_filename
        segments = name.removesuffix("/").split("/")
        check(len(name) <= 400 and all(map(safe_segment, segments)))
        kind = stat.S_IFMT(entry.external_attr >> 16)
        is_dir = name.endswith("/")
        check(kind in (0, stat.S_IFDIR if is_dir else stat.S_IFREG))
        check("/".join(segments) not in members)
        offset = entry.header_offset
        check(previous_end == offset and offset + 30 <= start)
        sig, _, flags, method, _, _, crc, compressed, size, name_len, extra_len = struct.unpack_from("<4s5H3I2H", data, offset)
        check(sig == b"PK\x03\x04" and flags == entry.flag_bits and method == entry.compress_type)
        check(not flags & ~0x80e and method in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED))
        check(method != zipfile.ZIP_STORED or entry.compress_size == entry.file_size)
        payload = offset + 30 + name_len + extra_len
        finish = payload + entry.compress_size
        check(finish <= start)
        local_name = data[offset + 30:offset + 30 + name_len].decode("utf-8" if flags & 0x800 else "cp437")
        check(local_name == name)
        expected = (entry.CRC, entry.compress_size, entry.file_size)
        if flags & 8:
            check(all(actual in (0, wanted) for actual, wanted in zip((crc, compressed, size), expected)))
            # The optional signature may also be a genuine CRC value.
            if finish + 16 <= start and data[finish:finish + 4] == b"PK\x07\x08" and struct.unpack_from("<3I", data, finish + 4) == expected:
                finish += 16
            else:
                check(finish + 12 <= start and struct.unpack_from("<3I", data, finish) == expected)
                finish += 12
        else:
            check((crc, compressed, size) == expected)
        if offset == 0:
            check(name == "mimetype" and method == zipfile.ZIP_STORED and extra_len == 0)
        previous_end = finish
        members["/".join(segments)] = (entry, payload)
    check(previous_end == start)
    return members

def file_entry(members, name):
    check(name in members and not members[name][0].is_dir())
    return members[name]

def read_member(data, member, cap):
    entry, offset = member
    if entry.file_size > cap:
        raise TooLarge()
    content = data[offset:offset + entry.compress_size]
    if entry.compress_type == zipfile.ZIP_DEFLATED:
        decompressor = zlib.decompressobj(-15)
        content = decompressor.decompress(content, entry.file_size + 1)
        check(decompressor.eof and not decompressor.unused_data and not decompressor.unconsumed_tail)
    check(len(content) == entry.file_size and zlib.crc32(content) == entry.CRC)
    return content

def xml(data, *, chapter=False):
    builder = TreeBuilder()
    parser = expat.ParserCreate(namespace_separator="}")
    depth = nodes = 0

    def qname(name):
        return "{" + name if "}" in name else name

    def start(name, attrs):
        nonlocal depth, nodes
        depth += 1
        nodes += 1
        if depth > 64 or nodes > 50000 or len(attrs) > 128:
            raise TooLarge()
        builder.start(qname(name), {qname(key): value for key, value in attrs.items()})

    def end(name):
        nonlocal depth
        builder.end(qname(name))
        depth -= 1

    def reject(*args):
        raise Invalid()

    def doctype(name, system_id, public_id, internal):
        check(chapter and name == "html" and system_id is None and public_id is None and not internal)

    parser.StartElementHandler = start
    parser.EndElementHandler = end
    parser.CharacterDataHandler = builder.data
    parser.StartDoctypeDeclHandler = doctype
    parser.ExternalEntityRefHandler = reject
    parser.Parse(data, True)
    return builder.close()

def one(root, tag):
    elements = root.findall(tag)
    check(len(elements) == 1)
    return elements[0]

def reading_order(data, members):
    def read_xml(path, expected_tag):
        root = xml(read_member(data, file_entry(members, path), MAX_XML))
        check(root.tag == expected_tag)
        check(all("{http://www.w3.org/XML/1998/namespace}base" not in node.attrib for node in root.iter()))
        return root

    container = read_xml("META-INF/container.xml", CONTAINER + "container")
    rootfiles = one(container, CONTAINER + "rootfiles")
    first = rootfiles.find(CONTAINER + "rootfile")
    check(first is not None and first.get("media-type") == "application/oebps-package+xml")
    package_path = member_path(first.get("full-path"))
    package = read_xml(package_path, OPF + "package")
    manifest = {}
    for item in one(package, OPF + "manifest").findall(OPF + "item"):
        item_id = item.get("id")
        check(item_id and item_id not in manifest and item.get("href") and item.get("media-type"))
        manifest[item_id] = item
    spine = one(package, OPF + "spine").findall(OPF + "itemref")
    check(spine)
    base = package_path.rpartition("/")[0]
    order = []
    for ref in spine:
        item_id = ref.get("idref")
        check(item_id in manifest)
        item = manifest[item_id]
        if item.get("media-type") == "application/xhtml+xml":
            path = member_path(item.get("href"), base)
            order.append((path, file_entry(members, path)))
        else:
            order.append(None)
    return package_path, order

def normalized(text):
    return " ".join(text.split())

def chapter_text(root):
    check(root.tag == XHTML + "html")
    body = one(root, XHTML + "body")
    title = root.find(f"{XHTML}head/{XHTML}title")
    headings = []
    chunks = []

    def collect(node):
        if not node.tag.startswith(XHTML):
            return
        name = node.tag[len(XHTML):]
        if name in OMIT or "hidden" in node.attrib:
            return
        block = name in BLOCK
        if block:
            chunks.append(" ")
        start = len(chunks)
        if node.text:
            chunks.append(node.text)
        for child in node:
            collect(child)
            if child.tail:
                chunks.append(child.tail)
        if name in HEADINGS and not headings:
            label = normalized("".join(chunks[start:]))[:120]
            if label:
                headings.append(label)
        if block:
            chunks.append(" ")

    collect(body)
    if headings:
        label = headings[0]
    elif title is not None:
        label = normalized(title.text or "")[:120] or None
    else:
        label = None
    return normalized("".join(chunks)), label

def search(data, query, limit):
    members = directory(data)
    check(read_member(data, file_entry(members, "mimetype"), 20) == b"application/epub+zip")
    package_path, order = reading_order(data, members)
    matches = []
    coverage = dict(spineEntries=len(order), scanned=0, skippedUnsupported=0, skippedSize=0, skippedBudget=0)
    used = 0
    truncated = False
    pattern = re.compile(re.escape(normalized(query)), re.IGNORECASE)
    for index, item in enumerate(order, 1):
        if item is None:
            coverage["skippedUnsupported"] += 1
            continue
        path, member = item
        size = member[0].file_size
        if size > MAX_XML:
            coverage["skippedSize"] += 1
            continue
        if coverage["scanned"] >= MAX_CHAPTERS or used + size > MAX_SCAN_BYTES:
            coverage["skippedBudget"] += 1
            continue
        text, label = chapter_text(xml(read_member(data, member, MAX_XML), chapter=True))
        used += size
        coverage["scanned"] += 1
        if truncated:
            continue
        for hit in pattern.finditer(text):
            if len(matches) == limit:
                truncated = True
                break
            left = max(0, hit.start() - 80)
            right = min(len(text), hit.end() + 80)
            matches.append(dict(
                member=path, spineIndex=index, chapter=label,
                excerpt=("…" if left else "") + text[left:right] + ("…" if right < len(text) else ""),
            ))
    return dict(packageMember=package_path, coverage=coverage, matches=matches, matchesTruncated=truncated)

try:
    query, limit = json.load(sys.stdin)
    with open(sys.argv[1], "rb") as book:
        data = book.read(16 * MIB + 1)
    if len(data) > 16 * MIB:
        raise TooLarge()
    result = json.dumps(search(data, query, limit), ensure_ascii=False)
    sys.stdout.buffer.write(result.encode("utf-8"))
except (Invalid, zipfile.BadZipFile, expat.ExpatError, UnicodeError, LookupError, struct.error, zlib.error, ValueError):
    sys.exit(2)
except TooLarge:
    sys.exit(3)
`

export const tool: ToolDefinition = {
  name: "local_ebook_lookup",
  title: "Search a workspace EPUB",
  description:
    "Find case-insensitive literal text in the primary EPUB reading order. " +
    "Pass an approved workspace artifact id or relative path. Returns short excerpts " +
    "with the EPUB member and spine position, plus how much of the spine was searched.",
  effect: "read",
  tags: ["workspace"],
  inputSchema: schema({
    targetId: stringProperty("Granted workspace target id.", { minLength: 1, maxLength: 200 }),
    file: stringProperty("Approved workspace artifact id (art_…) or relative path under the approved workspace root.", {
      minLength: 1,
      maxLength: 1024,
    }),
    query: stringProperty("Literal search phrase (case and whitespace are normalized).", {
      minLength: 1,
      maxLength: 200,
    }),
    limit: { type: "integer", minimum: 1, maximum: MAX_MATCHES, default: 5 },
  }, ["targetId", "file", "query"]),
  async run(ctx, args) {
    const input = assertObject(args)
    if (Object.keys(input).some((key) => !["targetId", "file", "query", "limit"].includes(key))) {
      throw new ToolInputError("Only targetId, file, query and limit are supported.")
    }
    const targetId = str(input, "targetId", { min: 1, max: 200 })
    const file = str(input, "file", { min: 1, max: 1024 })
    const query = str(input, "query", { min: 1, max: 200 })
    if (/\p{Cc}/u.test(query.replace(/\s/gu, ""))) {
      throw new ToolInputError("query must be a text phrase.")
    }
    const limit = input.limit === undefined ? 5 : input.limit
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MAX_MATCHES) {
      throw new ToolInputError(`limit must be an integer from 1 to ${MAX_MATCHES}.`)
    }
    const home = requireHome(ctx.home)
    const target = requireTarget(home, targetId, "workspace")
    if (!home.workspace) {
      throw new HomeToolError("unavailable", "This workspace is not configured.")
    }
    if (!ctx.exec) {
      throw new HomeToolError("unavailable", "The local EPUB reader is unavailable.")
    }
    const { name, bytes } = await home.workspace.open(target.id, file, MAX_INPUT_BYTES)
    // WorkspaceAccess.open may return only a prefix when the file is larger.
    if (bytes.length >= MAX_INPUT_BYTES) {
      throw new HomeToolError("too_large", "The EPUB must be smaller than 16 MiB.")
    }
    if (!/\.epub$/i.test(name)) {
      throw new HomeToolError("unsupported", "Choose a workspace file with an .epub extension.")
    }
    let dir: string | undefined
    try {
      dir = await mkdtemp(join(tmpdir(), "ofi-ebook-"))
      const staged = join(dir, "source.epub")
      await writeFile(staged, bytes, { flag: "wx", mode: 0o600 })
      const result = await ctx.exec(PYTHON, ["-I", "-S", "-c", SEARCH_EPUB, staged], {
        input: JSON.stringify([query, limit]),
        maxBytes: MAX_OUTPUT_BYTES,
        timeoutMs: TIMEOUT_MS,
      })
      if (result.timedOut) throw new HomeToolError("timeout", "The EPUB search timed out.")
      if (result.code === 2) throw new HomeToolError("invalid", "The EPUB is malformed or uses an unsupported or unsafe ZIP/XML structure.")
      if (result.code === 3) throw new HomeToolError("too_large", "The EPUB exceeds a parser resource limit.")
      if (result.code !== 0) throw new HomeToolError("unavailable", "The local EPUB reader requires /usr/bin/python3.")
      if (Buffer.byteLength(result.stdout, "utf8") >= MAX_OUTPUT_BYTES) {
        throw new HomeToolError("too_large", "The EPUB search result exceeds its output limit.")
      }
      const { packageMember, coverage, matches, matchesTruncated } = JSON.parse(result.stdout)
      return { targetId: target.id, name, packageMember, coverage, matches, matchesTruncated }
    } catch (error) {
      if (error instanceof HomeToolError) throw error
      throw new HomeToolError("unavailable", "The local EPUB reader could not complete the search.")
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  },
}
