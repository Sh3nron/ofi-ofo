# `local_compare_documents`

Compare the text of two caller-approved documents in one configured workspace.
The tool is read-only and returns the comparison inline.

```json
{
  "targetId": "local-docs",
  "files": ["drafts/previous.txt", "artifact:123e4567-e89b-12d3-a456-426614174000"]
}
```

`files` must contain exactly two entries, in **before**, **after** order. Each
entry can be a relative path under the target's approved root or an artifact
shared with this caller on this target. Use the `art_<UUID>` ID returned by
`local_pick_file` or the equivalent `artifact:<UUID>` selector. Both inputs are
resolved through the scoped workspace service. Absolute paths, URLs and
traversal are invalid.

## Comparison

Each input can be UTF-8 plain text or a PDF with a text layer. PDF input is
detected by its `%PDF-` header. PDFs require `pdftotext` from `poppler-utils` on
the gateway. The tool passes input bytes over stdin and reads the extracted
pages from stdout. It does not run OCR. A PDF with no extractable nonblank text
is rejected; pages that yielded no text in an otherwise readable PDF are
listed in `pagesWithoutText`.

The tool compares exact nonblank line occurrences, ignoring line-ending style
and blank or whitespace-only lines. Spacing and case within a nonblank line
are significant. Extra copies of a repeated line count as changes; earlier
occurrences are matched first. A changed line generally appears once in
`removals` and once in `additions`. Moving existing lines does not add or
remove occurrences, although `sameText` is `false` if the order changed.
PDF extraction order and line wrapping can affect the result. `sameText`
describes the compared text, without claims about meaning, visual layout,
images, formatting, or page breaks.

## Result

- `targetId`, `before`, `after`: The workspace and document summaries. Each
  summary includes the input `file`, `format` (`text` or `pdf`), and `lineCount`
  (nonblank lines). PDF summaries also have `pageCount` and `pagesWithoutText`.
- `sameText`: Whether the sequence of nonblank lines is identical.
- `additions`, `removals`: Each includes the total `count`, a bounded `lines`
  list, and a `truncated` flag. Additions refer to the after document and
  removals to the before document. Entries include `text` and a 1-based `line`
  number in the source text. PDF entries also have a 1-based `page` number;
  their `line` is relative to that page's extracted text. Positions include
  blank lines even though the comparison ignores them.

Input files are capped at 4 MiB each, with at most 1 MiB of plain or extracted
text, 25,000 nonblank lines, and 200 pages per PDF. Over-limit inputs fail
instead of comparing an incomplete prefix. Extraction has a 10-second timeout
per PDF within a 25-second comparison deadline. Inline change lists are sized
to fit below the gateway's 256 KiB result limit. Long entries include up to
512 Unicode code points and carry `textTruncated: true`. `truncated` is true
when any entry was shortened or omitted; `count` still covers all line
occurrences added or removed.
