# Remote playback

A source can offer remote playback for authenticated user sessions by providing
`listPlaybackDevices`, `sendDeviceCommand`, `setPlaybackReceiver` and
`decodeDeviceCommand` together with its realtime device message types. The
host binds each receiver to one connection slot. A source must check the
account, server and session on every read, command and incoming frame.
Never forward playback URLs, credentials or local paths between devices.

## Navigation and text on another screen

Set `SourcePlaybackDevice.remote` on a controllable screen belonging to
the current account. The screen can be idle. Offer only the keys it
advertises from [the standard key list](src/remote-input.ts). Offer
`fullscreen` only during video playback and `text` only for receivers
that explicitly support text input. Omit the controls when none apply.

Bind `remote.revision` to the connection, account, target session, device,
playback identity and available controls. Keep the revision stable as
the playback clock advances. Retire it when the screen disappears, the
viewer loses access, the item changes or the controls change.

`sendDeviceCommand` receives the reviewed revision with `remote-key` or
`remote-text`. Recheck the target and its capabilities just before sending.
Validate text with `validRemoteText` and preserve whitespace and Unicode.
Keep text out of URLs, logs, persisted state and retry queues. A successful
send acknowledges delivery to the server. The screen determines how to
apply the command.

Navigation and text are outbound requests. Never inject local keystrokes,
focus changes, navigation or text from a received command.

## Receiver video overlays

Only advertise the statistics overlay when the receiver requests
`SourceReceiverControls.statistics`. Advertise the playback controls overlay
when it requests `onScreenDisplay`. Withdraw each capability as soon as the
corresponding surface is unavailable. Recheck the controlling user and
server for every event. Decode the two overlay commands into
`{ type: 'toggle-stats' }` and `{ type: 'toggle-osd' }`, respectively.

Advertise fullscreen only when the host requests `fullscreen`. Decode it
as `{ type: 'toggle-fullscreen' }`. Use the current player's presentation
controls. A remote command cannot supply a browser user gesture. Keep
system fullscreen requests behind a local gesture.

The host calls only the matching handler of the video that received the
event. Drop events while idle, during audio playback and after the decoder
has been replaced. Never queue an overlay request for the next clip. The
receiver owns sampling, visibility and focus management.

## Receiver notices

Only advertise the server's display capability while the host requests
`messages` and the receiver is active. For notices authorized by the source
on this session, return a `SourceReceiverMessage` from `decodeDeviceCommand`.
The host displays plain text (up to 4096 characters) and an optional title
(up to 256). A positive integer `timeoutMs` expires from arrival. Omit it
to ask the viewer to dismiss the message. Notices cannot open links, launch
actions or authorize playback. Keep checking the controller's identity for
all media commands, even on servers that send notices without a user ID.

## Playback and queue edits

- `play` replaces the queue. With no queue, play the single item. Otherwise
  preserve every entry, including repeats, and start at the zero-based
  `queue.index`. The ID there must equal `itemId`. Only this occurrence has
  the requested version and track choices. Apply the starting position in
  seconds only on initial playback.
- `enqueue` inserts the given items in order after the current occurrence
  (`next`) or at the end (`last`). An idle receiver starts with the first
  entry. Resolve each item on the receiving account when it starts.
- `previous` selects the preceding occurrence when available. `next` and
  natural completion follow the same repeat rule. `rewind` and
  `fast-forward` use the receiving player's configured seek intervals.
- `seek-relative` uses a signed offset in seconds. Advertise `relativeSeek`
  only for a seekable item whose source supports this command. A receiver
  applies the offset to its own clock and clamps the result to the media.
  An absolute `seek` continues to use the supplied position in seconds.
- When the host advertises `queueModes`, enable the modes the source supports.
  `repeat` selects `none` (stop at the end), `one` (replay the current
  occurrence from zero) or `all` (wrap to the first occurrence). Replaying
  creates a new playback session and retains the occurrence ID.
- `shuffle` with `enabled: true` puts the playing occurrence first and
  randomizes the others. Disabling shuffle restores the original order at
  the current occurrence. Insertions apply to both orders. A replacement
  `play` resets both modes. Keep the restoration order private to the host.
- With `queueEdits`, a receiver accepts `select-entry` and `move-entry`
  by `queueId`, and `remove-entries` by a nonempty array of unique
  `queueIds`. A move uses the final zero-based index in the visible order.
  Selection restarts that occurrence. Removing the active entry starts the
  first survivor, or stops playback if none remain. Remove entries from
  both orders while shuffled. An unknown ID invalidates the entire edit.
  Other edits preserve the decoder, position, pause state and track choices.

The host passes the ordered entries and current index in
`SourcePlaybackReport.queue`. The opaque `queueId` identifies an occurrence
and survives insertions, retries and navigation back to it. Preserve it when
reporting the current selection. Report the item actually decoding for the
active entry in a multi-part video.

## Remote state

Set `playing.queueControls` when the receiver accepts insertions and relative
navigation. Expose only verified queue position and length to the controller.
When the server omits the queue, the receiver can enforce navigation bounds.
For inconsistent queue data, withhold the controls and position. A receiver revision must
change when membership, ordering, repeat mode, current occurrence, source or available
tracks change. Recheck the revision before dispatching a queue edit or
transport command. A stale selection must refresh before it can modify
playback. Do not retry commands on ambiguous transport failures.

## Reviewing another device's queue

When a device reports a verified queue position and revision, a source may
implement `readDeviceQueue(device, revision)`. Read the complete ordered
list on demand under the controller's current account. Return a
`SourceDeviceQueue` with the same index and length, plain titles, unique
opaque entry IDs and a separate review revision. Keep media IDs, receiver
occurrence IDs, account details and file locations inside the source.

An optional `editDeviceQueue(device, revision, queueRevision, edit)` accepts
only commands advertised in the review. The host uses the opaque IDs from
that review. Require the exact session, playback, order, selected occurrence
and command support on a fresh read before dispatch. Consume a review when
sending, even if the outcome is uncertain. Omit an action when the receiver
cannot preserve the intended order. Use `direct` for occurrence commands or
`restart` if selecting or moving requires replacing the playing queue. The
host warns about that restart before sending. A source may provide read-only
queues without implementing any edits.
