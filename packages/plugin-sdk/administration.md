# Administration in a source plugin

The Web, desktop, mobile and TV clients use the same [source session contract](src/index.ts) and [administration state](../app-state/src/admin.ts). Provide the server protocol in your source plugin. The host manages page navigation, draft edits, confirmation and rendering.

## Expose a page

For the signed-in person's own settings, declare `declarativeAccount` and implement `loadAccountState(page, uiLocale, formats)`. The first call uses an undefined page. Bind each revision to the authenticated user and check the current identity and permissions again before every change. The host offers this entry only to a signed-in user. It never grants access to server or item administration.

Account forms use `saveAccountState`, `readAccountImage` and `performAccountAction` with the same arguments and confirmation flow as their administration counterparts. Implement only the methods the form needs. They have their own dispatch even when the same session also administers the server. Account forms cannot open HTML or browse server directories. Keep passwords in secret fields and out of the baseline, returned values and messages.

Declare `declarativeAdmin` in the manifest's `sourceCapabilities`. Implement `loadAdminState` only on sessions authorized to administer this server. For an administrator API key, set `accountKind` to `'admin-api-key'` and `playable` to `false`. Check authorization when restoring the session and before sensitive operations. The server must authorize each request.

The host first calls `loadAdminState(undefined, presentation, uiLocale, formats)`. Subsequent calls pass a page identifier from the previous view's `pages`. Treat that identifier as input and verify access again. Keep provider IDs, server URLs and credentials out of page identifiers. The host can request `'form'` on platforms without an HTML editor.

For a read-only search page, set `query` to the input section ID in `section`, the status section ID in `results` and localized `applyLabel` and `resetLabel` strings. Use text, number, switch, select, multiselect or ordered record fields and return the applied values. Keep all other sections on that page limited to status cards. The host passes the visible enabled inputs as the fifth argument of `loadAdminState`. Validate the input and server capabilities on every read. Reset sends no query.

Mark only continuation links that accept those same criteria with `carryQuery: true`. The current navigation entry holds the applied criteria in memory for refreshes and Back. A continuation can return just status cards and further links. Query pages cannot grant writes, request credentials, embed documents or open directory pickers.

For a signed-in user who can edit individual items without server administration privileges, declare `declarativeItemAdmin` and implement `loadItemAdminState(page, presentation, uiLocale, formats)`. Return a `metadataPage` on authorized cards, details, music entries, photos and albums, with an optional localized `metadataPageLabel`. The item loader requires a page and never opens server settings. The same revision, action and confirmation rules apply. Reject unrelated pages inside the plugin and check the current grant again before each write. Sessions with full administration use `loadAdminState` for both server and item pages.

For a one-time file upload, use a `danger-action` with `attachment: 'file'`, a nonempty `extensions` list of lowercase suffixes and an optional `maxBytes` from 1 to 22,000,000. The host checks the selection and asks for confirmation. The action receives only the extension and base64 payload under its own field ID. Parse that value with `fileAttachment(value, extensions, maxBytes)` and use `attachmentBytes(file)` for a binary request. Validate the content on the server. Keep file bytes out of drafts, settings and logs.

A read-only screen can return the following value from an authenticated operation. Here `serverName` is the current server's name and `title` and `nameLabel` are localized strings supplied by the plugin.

```ts
const state: SourceAdminState = {
  schema: {
    version: 1,
    sections: [{
      id: 'identity',
      title,
      fields: [{ id: 'name', kind: 'status-card', label: nameLabel }]
    }]
  },
  values: { name: serverName },
  baselineSnapshot: { page: 'identity' }
}
```

Use the requested interface locale for labels and confirmations. `formats.formatLocale` and `formats.hourCycle` control localized numbers and times. Keep protocol values in their original representation for comparisons. Insert server names and user data after translation. Use stable, unique field IDs across sections.

## Live status pages

Return `live: { topic, refreshSeconds }` on an administration page to request a fresh read while the page is visible. Use a short topic identifier and an interval from 5 to 300 seconds. The host suspends updates during edits, confirmations and actions. Omit this option on forms that should only refresh manually.

An authenticated source may also declare `realtime.adminFeeds[topic]` with a `start` frame, a `stop` frame and the `event` message type. The host shares the subscription across visible views, restores it after reconnecting and stops it when the last view leaves. Updates invalidate a page. Each view reads the latest state under its own credentials. Event bodies are never exposed to the page or broadcast to other windows. Timed reads also work without a socket.

Use `additionalEvents` for up to 15 other message types delivered on the same connection. Message types must contain 1 to 128 characters. Topics with identical start and stop frames share one subscription. Each topic receives an invalidation only for its own declared message types. The subscription ends when the last interested topic leaves.

## Shared viewing

A source that supports shared history can expose a personal account
page listing the screens the viewer can control. Limit a personal action
to joining or leaving as the signed-in user. Keep other viewers and the
account directory private. Expose membership management for other users
only through a separately authorized administration page.

Use an opaque page ID and a single-use action review. Identify the screen
and affected viewer in the confirmation. Explain the effect on playback
and watched history. Recheck the session owner, target, playback identity,
membership and permissions before sending. Use a conditional write where
the server provides a validator. Consume the review before writing and
check the result against the server. Leaving can remove the viewer's last
grant to the screen. A missing reply must never trigger automatic replay.

## Keep account grants current

Implement `reviewAccess(signal)` to read the authenticated account and return
`{ reload, username }`. Request a reload when the source needs a new session
to apply changed grants. A name change alone can use `reload: false`. Never
infer authorization from a message body or socket close reason.

Map account events to `configuration-changed` in `realtime.invalidationTypes`.
Use `realtime.accessReviewCloseCodes` for remote closes that can mean the
credential was revoked. If a server silently changes grants, set
`realtime.accessReviewIntervalMs` to an integer from 30000 to 86400000.
The socket owner schedules one review per subscribed account, including
during reconnects. Each window reads its own account. An unchanged review
leaves forms, playback and subscriptions intact. Removing the last
subscription stops the timer.

## Edit settings and perform actions

For a list of HTTP or HTTPS origins, declare a `text` field with `multiline: true` and `format: 'http-origins'`. The host validates every line. Use the SDK's `httpOrigins(text)` to check the draft again when saving. It returns distinct normalized origins in input order, an empty array for a blank list or `undefined` for invalid input. Paths, credentials, query strings and fragments are rejected.

Use `multiselect` for library choices. Fetch the current allowed options in the source plugin, keep private paths out of option labels, and refresh the list before accepting edits. Retain stored values outside the editor's scope when applying a full configuration update.

Set `ordered: true` on a `multiselect` to let users rank the selected options. The first entry has the highest priority. Return unique option values in priority order, keep the same order when persisting changes, and compare the entire list on readback. The host shows that order in both the editor and conflict summaries. Convert server-specific representations inside the plugin.

For a single optional account, use a `select` with `required: false` and an empty value to clear the selection. Only send the account names and option values to the host. Keep a private record of the reviewed identities, refresh the server list before saving and reject a selected account whose identity or name changed. Preserve an unavailable saved account when other settings change.

| Operation | Plugin behavior |
| --- | --- |
| Save fields | List writable input IDs in `editableFields`. Implement `saveAdminState(changes, baselineSnapshot)` and return a freshly read `SourceAdminState`. Protect fields the server cannot round-trip with `asymmetricProtectedFields`. |
| Execute a command | Place a `danger-action` with a localized `confirmMessage` in the section containing its inputs. Implement `performAdminAction(actionId, values, baselineSnapshot)`. The host passes the visible, enabled action inputs in that section. Return `outcome` and a user-facing `message`. The client reloads after completion unless `refresh` is false, for example after shutdown. |
| Return to a list | A successful creation or removal can request `returnToParent: true`. The client reloads the parent list when the editor has a parent, no other section has pending changes and the result has no private disclosure. The plugin must also handle reloading the current page. |
| Remove the current item | Use a separate confirmation page. Display the item, any affected paths and the effect on other users. Verify current permission and identity immediately before submitting once. After confirming that the item is gone, return `itemRemoved: true` and `refresh: false` with a localized completion message. The host retires the revision, closes the item editor and refreshes the library. Keep this flag unset when removing a sidecar, an image or a list entry. |
| Browse server paths | Implement `browseAdminDirectory(baseline, fieldId, parent)` for a `directory-picker` or `file-picker`. An absent parent requests roots. Return a label and opaque value for each directory. File pickers also accept entries with `kind: 'file'`. The host only navigates through listed directories and only accepts a selection of the requested kind for this field and revision. Verify the path, type and permissions on the server again before saving. |

Set `cancellable` to true on a command to accept a fourth argument to `performAdminAction`. Its `id` identifies this invocation. The host aborts its `signal` on explicit cancellation or when the account loses access, including profile locking, credential replacement, disconnection, plugin deactivation and host shutdown. Scope any remote cancellation to this invocation. Report the actual result even when completion races with cancellation. The host discards results from revoked accounts.

Each loaded view replaces the previous revision for its connection. The host keeps `baselineSnapshot` out of the rendered view and sends it back on the next operation. It crosses the plugin boundary. Keep credentials and unredacted source records in the session and use opaque references for those records. Reject stale references with `Error('configuration-changed')`.

The host runs page loads in order within one session, including loads requested during a save or command. Additional mutations cannot queue behind an operation on the same form. Cancellation remains available while the command runs. Resource and directory reads may overlap a page change. The host discards their results when the originating revision expires and rejects late results after access is revoked.

Use `actionDraftKeys` to preserve unsent action inputs across page refreshes. Map each text, number, switch, select, multiselect or record list field ID to a unique opaque key of up to 128 ASCII letters, digits, dots, underscores, colons or hyphens. Dynamic file and directory pickers can retain a user's selection. The host checks each parent and the selected entry again under the new revision. Never reuse grants from a previous revision. Secrets cannot opt in.

Keep the key stable for the same record and option identities, even if its display index changes. Replace it when a selection could change meaning. The host requires separate action confirmation and excludes these fields from bulk saves. Successful actions consume their section's drafts.

Before a write, validate the target, field names and values against the latest server state. Preserve unrelated properties on endpoints that replace an entire object. Re-read the result to check that the requested change took effect. Consume the grant before issuing a non-idempotent request. A lost response can mean the server has already applied the command.

Never return credentials in status cards, messages, diagnostics or defaults. For a confirmed one-time disclosure, use `SourceAdminActionResult.secret`. The host dismisses the disclosure on navigation and after one minute. Use `secret` input fields for write-only values.

## Serve a legacy configuration document

For an ordered set supplied by the source, use a `record-list` with `fixedRows: true`, a `recordKey` and a complete `defaultValue`. Give each row a unique nonempty identity. Mark source-owned columns with `readOnly: true`. The user can move rows and edit the remaining cells. Validate the submitted rows against the freshly loaded schema in the plugin and check that the source still offers the choices the user reviewed. Keep private data outside both the initial values and the schema.

Use `document` for an HTML configuration page and return a schema-based alternative when `presentation` is `'form'`. The isolated frame receives no administrator token. Its adapter uses a message channel to read configuration, request a save, or load a stylesheet or script. The host confirms saves.

If the page needs resources, implement `readAdminResource(baseline, reference, kind)`. Check the current plugin owner, exact resource grant, origin, path and MIME type. Reject ambiguous names. Bundle the controller with its dependencies in a single module. The client cannot resolve arbitrary imports from the server or expose native APIs to the frame.

## Examples and verification

- [Shared source operations](../plugins/media-browser-admin.mjs) implement configuration merge, registered controller loading and administrator-key restoration.
- [Package selection](../plugins/media-browser-packages.mjs) checks the selected repository, release and checksum before installation. The [server directory workflow](../plugins/source-mediamanager/node-admin.mjs) keeps the inspected package and installed version on the connection. The host renders a review, then submits a separate confirmation without a replacement path or digest.
- [Live TV sources](../plugins/media-browser-live.mjs) keep subscription URLs private. [Channel mappings](../plugins/media-browser-mappings.mjs) demonstrate a command where repeating a successful assignment could undo it. The [MediaManager source](../plugins/source-mediamanager/configuration-admin.mjs) binds the final configuration read to that single write. After a conflict, reload the page and review the current assignment.
- [Guide accounts](../plugins/media-browser-lineups.mjs) use a single opaque page while verifying an account, looking up local lineups and selecting tuners. The source retains the server identity and postal code. Reopen the source list after an interrupted creation to check whether the server saved it.
- [Administration tests](../../tests/plugins/server-admin.test.ts) exercise stale views, grant checks and interrupted writes. [Real server tests](../../tests/integration/server-admin.mjs) read back changes from isolated instances.
