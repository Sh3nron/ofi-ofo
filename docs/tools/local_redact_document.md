# `local_redact_document`

Creates a new redacted artifact from one approved file in a configured
`workspace` target. `file` is a shared workspace artifact ID or a relative
path under the target's approved root. The tool reads through `workspace.open`
and publishes through `workspace.publish` to the same target. The source file
and any earlier copies still exist. The result contains `targetId` and the
new `artifact` (`artifactId`, `name`, `size`), plus `pages` for PDF output.
The tool returns no document preview or replacement literals.

## UTF-8 text

```json
{
  "targetId": "local-docs",
  "file": "reports/draft.txt",
  "replacements": [
    { "find": "ACCT-12345", "replace": "[redacted]" },
    { "find": "private@example.test", "replace": "" }
  ]
}
```

The tool accepts a `.txt` file with valid UTF-8. It applies replacements in
the given order, replacing all non-overlapping, case-sensitive occurrences of
each `find` with the literal `replace` string. An empty `replace` deletes the
match. Matching does not use regular expressions or Unicode normalization.
Each rule must find a match at its turn, and every requested `find` must be
absent from the final text. Otherwise the tool publishes nothing.
Successful calls write `redacted.txt`; this path has no system binary
dependencies.

## PDF

```json
{
  "targetId": "local-docs",
  "file": "reports/draft.pdf",
  "rectangles": [
    { "page": 1, "x": 128, "y": 288, "width": 720, "height": 176 }
  ]
}
```

Use a `.pdf` with a `%PDF-` header. The rectangle starts at pixel `(x, y)`,
measured from the upper-left of the page as rendered by Poppler with
`pdftoppm -scale-to 1600 -cropbox` (including page rotation). Page numbers
start at 1; coordinates start at 0. Rectangles have positive integer
dimensions and must fit wholly inside the rendered page. Use the actual
rendered image dimensions when measuring, and cover the full sensitive
region, including any pixels at its edges.

The tool overwrites the specified RGB pixels with black before embedding the
images in a newly built PDF. It copies no original text layer, metadata,
attachments, forms, links, or PDF objects. All pages are rasterized, so
search, selectable text, accessibility structure and interactive features
are lost; page proportions are retained and physical print sizes can
change. The tool publishes `redacted.pdf` only after `pdftotext` confirms
that there is no extractable text and returns the expected page separators.
The verification covers the text layer; visual content outside the supplied
rectangles remains, including text visible in the pixels. Review the
rendered result against the regions intended for redaction.

The PDF path requires Linux with `/usr/bin/prlimit` (`util-linux` on Debian,
`util-linux-misc` in the Alpine-based Docker image),
`/usr/bin/pdftoppm`, and `/usr/bin/pdftotext` (Poppler, packaged as
`poppler-utils` on Debian/Ubuntu). It runs these fixed binaries without a
shell, stages the source and rasters in a private temporary directory, and
removes the directory before publication. PDFs that cannot be rendered and
verified without Poppler diagnostics fail without producing an artifact.

## Limits

- One approved input up to 8 MiB and one output up to 16 MiB.
- Exactly one rule list: up to 32 text replacements (1,024 UTF-16 code units
  per literal and 100,000 matches total) or up to 64 PDF rectangles.
- At most 8 PDF pages. The renderer is asked for at most 9 pages to detect
  over-limit inputs. Each raster is capped at 1,601 × 1,601 pixels, with
  subprocess address space capped at 512 MiB.
- Each subprocess has a timeout of up to 30 seconds, within a 45-second
  processing deadline before publication.
- Other formats, password-protected PDFs that require a password to open,
  and callers' own commands, output names or absolute paths are unsupported.
