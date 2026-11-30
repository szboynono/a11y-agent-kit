# Session setup and budgets

Use Node.js 22.12+ and matching Chromium. See [first use](../../../examples/first-use.md) for installation and a starter manifest. Use the real absolute project path and the running HTTP(S) URL. Keep inputs under `evidence/` so they stay outside the source fingerprint. For remote targets, use an empty workspace and follow the [remote-site guide](../../../examples/remote-site.md).

## Choose the transport

- **CLI:** Start `npx -y a11y-agent-kit@0.1.2 audit-agent evidence/audit-manifest.json` for the published package. For a source audit, use `node /absolute/path/to/a11y-agent-kit/src/cli.js audit-agent evidence/audit-manifest.json` with dependencies available. Omit manifest `actions`, keep the JSONL process open, and send a `step` with `snapshot` and `axe` first.
- **Published MCP:** Register `npx -y a11y-agent-kit@0.1.2 serve` as local stdio. For Claude Code, use `claude mcp add a11y-agent-kit -- npx -y a11y-agent-kit@0.1.2 serve`. It takes one audit per connection. Use the matching CLI for review and report rendering.
- **Source MCP:** Configure your host to run `node /absolute/path/to/a11y-agent-kit/src/cli.js serve` with dependencies available. See [host configuration](../../../examples/byoa-audit.md#mcp-connection). The public stdio command supports sequential audits and [post-submit review and report pages](submission-and-review.md#source-stdio-review-and-report).
- **Fixed batch:** With `audit MANIFEST.json --summary` and no `actions`, the initial collection includes DOM/ARIA, axe, screenshots, a 320 CSS px view, text spacing overrides and a bounded keyboard sample. Use the [batch submission flow](../../../examples/byoa-audit.md#batch-fallback-and-review). The older `audit-live` transport takes one action per line.

Plain source `serve` exposes the five audit tools. If an existing script uses `a11y_analyze`, `a11y_verify` or `a11y_check_evidence`, add `--legacy-tools` after `serve` in its source server arguments and reconnect. Published 0.1.2 exposes these tools with plain `serve`.

## MCP session start

1. Call `a11y_audit_start` with `{"manifest":{"projectRoot":"/absolute/project","url":"http://127.0.0.1:3000/"}}`, omitting `actions`. If the task specifies multiple viewports, use `viewport` for the first and `viewports` for the rest so coverage can compare captures against scope.
2. Use the returned `runId` with each `a11y_audit_request` and `a11y_audit_close`. Put the ordinary JSONL request in `request`, for example `{"runId":"RETURNED_ID","request":{"tool":"step","actions":[{"action":"axe"}]}}`. The in-session evidence guide is available through `{"tool":"read","options":{"view":"guide"}}`.
3. Check `startup.success`. By default start spends one call and two actions on snapshot and axe. With `startupAxe:false`, run those actions yourself. Startup lists compact axe candidates in `startup.axe`, prioritizing one representative node per rule before the remaining nodes. Follow `pagination.nextRequest` for the rest. `draftFinding` is shaped for a host's findings tool. To checkpoint in this kit, adopt candidates by ID or use [proposal fields](submission-and-review.md). Adoption leaves the evidence requirements in place.
4. Add `startupSweep:true` only if automatic interaction is authorized and startup axe is enabled. This uses one additional call and one action per browser action. The sweep records up to 25 global Tab presses, resets to the entry URL and captures the narrowest declared alternate viewport if present. The press records show traversal, and operation still requires an observed activation. Reset cannot undo side effects, and the reloaded document needs a fresh axe scan. Check `startup.sweep` for failures and restoration before using its evidence.

The sweep's `focusLost` entries record when focus falls to the body during traversal. The sweep has a 45-second soft deadline. Cleanup reserves two actions and 30 seconds, subject to cancellation and the hard audit deadline. Browser operations without timeout support and evidence writes can exceed the soft deadline. The cleanup watchdog stops the browser if its reserve expires. Treat failed restoration as incomplete.

## Status observations and checkpoint feedback

For a 4.1.3 status claim, send an `observe_status` action in a `step` request. For example:

```json
{"tool":"step","actions":[{"action":"observe_status","trigger":{"action":"click","selector":"#go"},"windowMs":1000,"expectedText":"Saved"}]}
```

This costs one call and three actions for the before snapshot, trigger and after snapshot. A `fill` or already-focused `press` can also trigger the observation. Read `/result/statusObservation` on the retained trigger record for bounded changes, focus and live-region facts. Review applicability, stable endpoints and truncation against the [evidence policy](evidence-policy-v2.md).

On checkpoint rejection, use `error.issues` for field paths and messages and `error.expectedFinding` for the expected finding shape when provided. Correct the cited fields before retrying. When present, checkpoint and submit ACKs include `targets.rows`. Use `stableSelector` for reproduction steps and keep the observed `selector` as evidence. Read `stableSelectorConfidence` and the current-page match check `stableSelectorLive` when provided. An ambiguous live match can omit the stable selector.

## Retention and audit scope

Retained plans and records omit fill argument values, password and hidden input values, ARIA input values, inline script text and axe HTML snippets. Use captured DOM records for markup evidence and keep replay values in the user's approved runtime context. The omission policy is not a general secret scanner. Visible page content, URLs, other attributes and images can contain sensitive material.

Preserve the selected catalog and declared scope, including incomplete work, errors and untested areas. Do not get a clean report by shrinking scope, dropping unresolved claims or testing only easy criteria.

## Close, recover and start again

Public source stdio allows one active audit at a time. After a successful submit or explicit `a11y_audit_close({runId})`, start again and use the new `runId`. A replacement takes effect after its successful start reply is written. Failed or cancelled replacements preserve the prior run while the connection stays open. After replacement, the prior ID returns `AUDIT_RUN_MISMATCH` for request and close. The trusted runtime profile and published 0.1.2 require a new connection per audit.

If submit fails and the run still accepts requests, correct the error and retry. Explicitly close an expired run before starting another. If close fails, reconnect. Close, EOF and `{"command":"finish"}` (CLI) retain drafts without submitting. Use the returned collection and checkpoint paths with the [matching CLI recovery commands](submission-and-review.md#recover-a-saved-draft).

## Original MCP image output

`view` returns the verified original PNG path and hash by default. If the host can read MCP images and is authorized to receive the pixels, send top-level `imageOutput:"inline"` with the `view` request and `runId`. The original PNG arrives in an image block, outside bounded JSON metadata. Inspect the image before any visual claim. A view costs one call and no browser actions. Inline output is capped at 2 MiB raw PNG and 16 million pixels. Use the local path and viewer if inline delivery fails. [MCP image details](../../../docs/mcp-images.md)

## Budget and response bounds

Defaults are 60 attempted requests, up to 180 actions, and 600 seconds including host idle time. Exploration normally ends at 480 seconds, leaving a finalization window. `maxToolCalls` (1–60) belongs to agent manifests for MCP or JSONL, and is rejected by batch `audit` and `audit-live`. Reads, inventory, views and failed requests that reach the session consume attempts. Invalid outer MCP envelopes and wrong run IDs are rejected before dispatch. Explicit close remains available after exhaustion.

Check `budget.remainingWallMs`, `remainingExplorationMs`, `remainingToolCalls`, and `stage` after every operation. Reserve time and calls for checkpoint and explicit submit. Verify the delivered submit ACK includes `success:true` and `delivery.submission:"submitted"`. A saved checkpoint alone is a draft. [Checkpoint and submit](../SKILL.md#checkpoint-and-submit)

Budget hints say **plenty left** above half of every configured call, action and exploration-time allowance, and **about half left** at or below half of any allowance. **Finalize now** appears when exploration ends, at most three calls remain, or no actions remain. These are advisory thresholds.

MCP text is bounded to 20,000 UTF-8 bytes and CLI JSONL to 64 KiB. Use cursors and the [original record read handles](record-retrieval.md) when output is bounded. Original records retain identity and truncation flags. Pagination retrieves retained data only, and cursors belong to the current process.
