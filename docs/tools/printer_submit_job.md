# `printer_submit_job`

Submit exactly one PDF print job to a printer that the gateway operator has
configured locally. The tool encodes a standard IPP/1.1 Print-Job request and
sends it over HTTP or HTTPS to the printer's IPP endpoint.

A successful result means only that the printer **accepted** the job and
returned a job-id. It does **not** confirm that the document has physically
printed.

## Configuration

`printer_submit_job` follows the printer target shape in
`src/home/contract.ts`:

```json
{
  "id": "office-printer",
  "name": "Office printer",
  "room": "Office",
  "kind": "printer",
  "url": "ipp://printer.local/ipp/print"
}
```

The configured `url` must:

- use `ipp://` or `ipps://`;
- include an explicit printer path such as `/ipp/print` (the root path `/` is
  rejected);
- contain no credentials, query, or fragment;
- contain no whitespace, backslash, or dot segments.

Conversion for transport:

| Configured URL | Request URL |
| --- | --- |
| `ipp://printer.local/ipp/print` | `http://printer.local:631/ipp/print` |
| `ipps://printer.local/ipp/print` | `https://printer.local:631/ipp/print` |
| `ipp://printer.local:6310/ipp/print` | `http://printer.local:6310/ipp/print` |

An explicit port is preserved; otherwise port 631 is used. The IPP
`printer-uri` attribute carries the canonical `ipp://`/`ipps://` URI.

Only printers in the caller's allowed home targets can be used. The caller
chooses a target by `targetId` only: supplying a URL, a file path, or a command
is rejected, so the assistant cannot make the gateway print from arbitrary
locations or contact arbitrary IPP endpoints.

## Inputs

| Field | Required | Description |
| --- | --- | --- |
| `targetId` | yes | Id of an allowlisted printer target. |
| `pdfBase64` | yes | Canonical standard base64 encoding of one PDF. |
| `jobName` | no | Short job name, at most 128 characters, no control characters. |

`pdfBase64` rules:

- standard base64 alphabet (`+/`), not base64url;
- correct padding to a multiple of four;
- no whitespace, data URL prefix, or non-canonical padding bits — the value
  must re-encode to itself;
- at most 512 KiB (524288 bytes) once decoded;
- decoded bytes must begin with `%PDF-`.

If `jobName` is omitted, no `job-name` attribute is sent and the printer
applies its own default.

## Behaviour

For each call the tool sends **one** IPP Print-Job request:

- HTTP `POST`, `redirect: "error"` — redirects are never followed;
- `Content-Type: application/ipp` and `Accept: application/ipp`;
- a 10 second request timeout (`AbortSignal.timeout`);
- IPP operation attributes `attributes-charset`, `attributes-natural-language`,
  `printer-uri`, `requesting-user-name`, optional `job-name`, and
  `document-format: application/pdf`, followed by the raw PDF bytes;
- the response is bounded to 32 KiB and parsed as IPP/1.1. The response
  version, request-id, attribute framing, and job-id are validated.

Accepted responses are IPP successful statuses `0x0000`–`0x0002` with a
matching request-id and a `job-id`.

Example result:

```json
{
  "targetId": "office-printer",
  "accepted": true,
  "status": "accepted",
  "jobId": 42,
  "requestId": 123456789,
  "ippStatusCode": 0,
  "physicalPrintConfirmed": false,
  "message": "Printer accepted job 42, but this does not confirm that the document has physically printed."
}
```

Printer-supplied response details such as `job-uri` and `status-message` are
parsed only inside the decoder and are never included in tool results or
errors, because they can contain endpoint addresses, local paths, or text
echoed from the submitted job. Results carry the confirmed job-id and status
only; errors carry generic outcome guidance (plus numeric HTTP/IPP status
codes).

## Outcomes and retries

| Outcome | Meaning | Retry guidance |
| --- | --- | --- |
| `accepted` | The printer returned a job-id. Physical printing is not confirmed. | Do not submit again unless the user asks for another copy. |
| `offline` | The connection or DNS lookup failed before the printer accepted anything (for example connection refused). | Safe to try again later. |
| IPP/HTTP rejection | The printer explicitly rejected the job (IPP client/server error status, or a non-redirect HTTP error) and returned no job-id. | Fix the cause first; do not blindly resubmit. |
| `ambiguous` | The outcome is unknown: timeout, connection reset after sending, unreadable/oversized response, malformed response, mismatched request-id, or success without a job-id. The job **may have been accepted**. | **Do not retry automatically.** Check the printer queue first to avoid a duplicate print. |

The tool itself never retries. Callers and automations must not retry
ambiguous outcomes either, because the original request may already have
queued or printed the document.

Redirect responses are rejected (`redirect: "error"`), since following them
could silently retarget the job to a different endpoint; reconfigure the local
printer target URL instead if a printer moves.

## Errors

Errors are reported as home tool errors with these codes:

- `invalid` — malformed arguments, non-canonical or non-PDF `pdfBase64`,
  unsupported extra arguments, or an IPP client-error rejection;
- `too_large` — the decoded PDF exceeds 512 KiB;
- `unsupported` — the configured URL is not `ipp://`/`ipps://`, the printer
  endpoint/operation is not supported (HTTP 404/405/410 or selected IPP
  statuses);
- `offline` — the printer could not be reached before submission;
- `timeout` — the request timed out; the outcome is ambiguous;
- `unavailable` — the printer or transport failed, or the outcome is ambiguous
  (the message says so explicitly).
