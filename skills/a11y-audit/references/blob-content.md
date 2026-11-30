# Blob content identity

## Bounded blob content identity

`blob_digest` reads one existing main-document CSS target's literal `href` or `src`. It accepts only `selector`, `attribute: "href" | "src"`, optional positive integer `maxBytes` (default 1048576, maximum 8388608), and integer `timeoutMs` (default 3000, range 1–5000). It requires a `blob:` URL with an inner HTTP(S) origin exactly matching the current page. Missing, ambiguous, foreign-origin, null-origin and non-blob sources fail before fetching. There is no supplied-URL fetch or main-world fallback.

Example for an application that has already created `#download`:

```json
{"tool":"step","actions":[{"action":"wait_for","selector":"#download","condition":"attached"},{"action":"blob_digest","selector":"#download","attribute":"href","maxBytes":1048576,"timeoutMs":3000},{"action":"inspect","selector":"#download"},{"action":"screenshot"}]}
```

The same strict action is accepted by batch/live CLI and MCP `step`; the same six audit requests are available. Each valid attempt costs one action, with no retries. The effective deadline includes initial DOM observation and remaining executor time. Chromium reads bounded complete bytes in a separate CDP isolated world, then Node computes SHA-256 on decoded bytes. Oversize, timeout, revoked-source, navigation and browser failures retain a failed action without a partial digest. Empty blobs are valid. Exact browser-reported MIME is retained; an empty type stays empty. SHA-256 describes bytes; compare MIME separately when representation identity matters.

Successful metadata includes `algorithm`, `sha256`, byte `size`, `mimeType`, the unchanged `originalBlobURL`, selector/attribute, `complete:true` and original node/document/state binding. The isolated target reference and mutation observer are established before the initial DOM observation. Source-attribute changes and target removal/replacement are tracked through final verification, including a source changed then restored; current unique-selector and document identity must also match. The pinned target must be present in the original bounded visible DOM observation. Before/after state IDs and whole-state stability remain recorded; unrelated page changes do not by themselves invalidate target binding.

Cleanup dispatches abort/disconnect, object release and session detach independently. It waits at most 100 ms and never beyond the remaining executor budget. Late completions are handled without delaying the action result; cleanup of an unresponsive renderer is best effort until that renderer resumes or the browser context closes. A timeout still retains no digest.

Body bytes are transient in Chromium/CDP/Node memory and never written into returned evidence, CLI/MCP projections or artifacts. Metadata JSON uses existing private evidence storage. Existing DOM/PNG privacy policy still applies; URLs and visible content may be sensitive. Do not commit third-party bodies or private metadata to Git. This isolates byte reading from page-patched fetch/crypto/DOM prototypes; it does not upgrade existing DOM capture trust, establish OS authenticity, or attest a hostile page as safe.

Use the hash to identify the resource bytes. Keep the original blob UUID and URL in the evidence. Establish DOM identity, evidence equivalence and WCAG findings with the corresponding audit evidence.
