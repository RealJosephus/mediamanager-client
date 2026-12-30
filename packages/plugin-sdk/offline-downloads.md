# Original file downloads

A source with `offlineDownload` exposes the accessible editions of a personal
account through `versions[].downloadable`. Only offer editions whose original
file the account can save. Keep authorization checks in the source and on the
server for every request, including retries.

Declare `offlineDownload` and implement the transfer method for each target
host. Web, PWA, Android TV and Apple TV consume `openDownload`. The Tauri
transfer service uses `downloadSource`. Implement both to support both paths.
At sign-in, session restoration and access refresh the host checks for the
method its download service uses. An account without that method or a host
without a download service cannot start a transfer.

The host uses the edition's `id` as the offline key by default. If a distinct
catalog item identifies the file, supply its stable key in `downloadId`.
The host uses that key for the offline record and passes it as `versionId`
to both transfer methods. Playback and watch history retain the stream ID.

The host supplies the saved stream ID as `request.mediaSourceId` for
streaming and as the optional third argument of `downloadSource` for native
transfers. Check that the selected stream still identifies this original
on the requested catalog item. Repeat this check on resumption. A missing
or reassigned edition cannot fall back to another file or to the default
version. When no stream ID is supplied, require an unambiguous original.

For multi-file editions, declare the total file count in `partCount`.
When the catalog record for that edition differs from the stream ID, set
`versionItemId` on its details. Return the ordered continuations from
`videoExtras` with kind `parts`. Each continuation needs its own accessible
details and original file grant. The host checks the entire order before
starting, saves each file separately and keeps watch history per stream.
Offline playback follows the saved order within a single account. Removing
one file leaves the others intact. Retrying an incomplete set fetches just
the missing files and leaves paused transfers under the user's control.
The host runs up to two transfers at a time per batch. A lock, account
replacement or sign-out invalidates the batch, including files still waiting
for a transfer. Unlocking the profile does not restart an old batch.

Each stored part carries the same digest of the ordered item, file and
playback source keys. A surviving tail therefore identifies the original
order even after all earlier files disappear. The host checks the order
again when claiming a file. A repair also checks the displayed revisions
of retained parts so it cannot silently restore a file deleted in another
window. Changing the edition requires removing its old copies first.

The host binds pause, resume, playback and deletion to the copy displayed
in the download list or search results. A new transfer invalidates actions
from an older view of the same file. Saving a title again cannot restart
a paused transfer. Playback checkpoints stay bound to the opened copy.

Implement `openDownload(itemId, versionId, request)` for streaming hosts.
Return the original response with its HTTP status, headers and streaming body.
Pass the abort signal through to the transport. When `request.resume` is set,
send an open-ended range from `offset` and the supplied validator in
`If-Range`. A server may cap each response. The host checks every interval
against the file length and resumes at its exclusive end. The final block
of each declared interval is checkpointed only after a clean end of body.
A full 200 replaces the previous bytes when its first nonempty block is
ready to write. An empty response or a failure before that block preserves
the durable prefix and its validators. An unverifiable range can trigger
one fresh request.

The host retains a valid `Last-Modified` observed with committed bytes even
when the strong ETag is used for `If-Range`. Every continuation must keep
both known values, including after a pause or application restart.

Android TV and Apple TV use the streaming method through the isolated
source runtime. The host writes one private file per original and never
exports it to the device's shared media browser. Android TV stores originals
in the app's files directory and excludes them from cloud backup and device
transfer. Apple TV stores them in its reclaimable cache. The host verifies
the length before resuming or
opening a file and starts over if the file no longer matches its checkpoint.
Ordinary local replay and watch history do not require a plugin session.

The host retains normalized provider IDs for the saved edition. When a
cross-source history destination is configured, a pause, exit, completion
or periodic checkpoint can enqueue playback against the original stream ID.
The host verifies both accounts and the current destination before delivery.
Local playback never creates a remote streaming session. A history upload
does not mark the original server's playback position as synchronized.

For native transfers implement `downloadSource(itemId, versionId, mediaSourceId?)`. Return a
short-lived URL and request headers within the plugin's download policy.
The host sets the range and encoding headers. Keep request credentials out
of catalog items, download records, playback addresses and diagnostics.

If a delivery route supports filtered streams, declare `downloadRangeHeaders`
on the session using the same ten distinct field names as
`SourceMediaRangeHeaders` and expose the fields to cross-origin readers.
The host permits a delivery hint and a decimal zero count of removed bytes.
Window metadata, changed track lists, retained byte counts and nonzero or
ambiguous removal counts invalidate an original file. These names grant no
additional network permissions.

Expose `Content-Range`, `Content-Length`, `Content-Encoding`, `Content-Type`,
`ETag`, `Last-Modified` and `Date` on cross-origin downloads. Use an identity
body and a strong entity tag when available. With no entity tag, a valid HTTP
modification date at least 60 seconds before the response date can authorize
resumption. Otherwise an interrupted download restarts from byte zero.
