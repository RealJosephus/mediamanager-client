# Account presentation and home editing

A source supplies `SourcePresentationContract` through its session. The host renders the returned sections, library views, criteria, language choices and settings. Keep the provider's raw documents, authorization, page builders and network access inside the session. Do not send access tokens or request templates to the host.

## Revisions and pages

Issue a fresh opaque revision for each presentation, scoped to the current account and presentation request. A new presentation invalidates earlier page and editor requests. Recheck the revision after asynchronous work and fail with `configuration-changed` if it is stale. Use stable section identities within a revision. One source block can expand into several visible sections. Return its origin ID where available.

Use `homeEditor(revision)` to return the complete editable order, including disabled and unrecognized blocks. Keep unrecognized settings in the source document when saving. Mark unsafe or ambiguous layouts read-only. Report the available choices and optional controls from this account's capabilities. For fixed slots, report the position's default and whether a matching explicit value resets that slot.

## Choices

Only advertise supported `lookups` alongside `homeCandidates`. Honor the requested group, media types, search and offset. Each result supplies an opaque value and a human-readable label. Return a continuation offset or `null` at the end. Bind choices to this editor and the account's accessible libraries.

A `saved` lookup resolves up to 32 previously selected values from the same editor and group. Validate these IDs before looking them up. Omit inaccessible entries and preserve unavailable selections on unrelated edits. Resolving a saved label must never grant permission to add an arbitrary ID. Recheck the selected values at commit time.

## Writes and cancellation

For a fixed layout, `replace` supplies the complete ordered list of slot choices. For a dynamic layout, `save` creates a block with an empty ID or updates an existing block by ID. A `move` index is the final zero-based position in the full editor order. Confirm the resulting order, including unknown rows. A `delete` targets a single block. Report `resetsWhenEmpty` if removing the final block restores a default layout.

Apply `updatePresentation` as a patch. Read the latest document and compare affected fields against the editor baseline before saving. Use source preconditions when available and preserve unrelated fields. Return a fresh presentation after a successful change. Reject changed preconditions and unconfirmed writes with `configuration-changed`.

The host serializes home and preference writes per account. Both methods receive an optional `AbortSignal` as argument three. Forward it to reads and writes, check it after awaits and before every side effect, including device storage. A lock, disconnect or account change can revoke an operation even when the account returns before a read completes. Never resume a revoked write. If a previous step was already committed, re-read it on the next presentation.
