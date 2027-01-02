# Account presentation and home editing

A source supplies `SourcePresentationContract` through its session. The host renders the returned sections, library views, criteria, language choices and settings. Keep the provider's raw documents, authorization, page builders and network access inside the session. Do not send access tokens or request templates to the host.

## Resolving discovery cards

A playable source with an exact external identifier query can expose
`SourceSession.matchCatalog(domain, ids, offset, signal?)`. Only search the connected
account's accessible movies or series. The host supplies normalized provider IDs
without the discovery title, credentials or other accounts' item IDs. Each
result must share at least one requested ID and agree on every shared provider.
Return the source item ID, title and verified provider IDs, plus the episode
order for a series when available.

Start at zero. Return a stable list of distinct items with the next absolute
offset, or `null` at the end. Use an empty final page for no matches. Throw on
unavailable, incomplete or unauthorized reads so the host can retry that account.
The host verifies all pages before caching positive results within the account's
catalog scope. Sources without this method use the existing title search and
the same provider ID checks. Normal shelf browsing is independent of this hook.

Movie and series pages use absolute offsets in the original result set. Advance
past all returned rows, including any the source hides. Keep series folders
browsable even when the folder itself cannot play. An individual movie marked
unplayable on a playback account cannot serve as a playable edition. Read-only
accounts can still provide artwork. The resume shelf can mix video kinds and
only explicitly identified, playable movies contribute to the movie index.

The final optional argument to `browseMovies`, `browseSeries`, `browseTrending`,
`catalogDetails`, `matchCatalog`, `details`, `seriesSeasons`, `seasonEpisodes`,
`missingEpisodes`, `nextUp` and `videoExtras` is an operation-local abort signal. Forward
it to the transport and check it before publishing results or writing cache
entries. When several callers share a request, keep it alive for the remaining
callers and release it as soon as the last caller cancels.

The same contract applies to `browseBooks`, `browsePhotos`, `browseArtists`,
`browseMusicGenres`, `browseGenreTracks`, `browseAlbums`, `browseTracks`,
`browseAudiobooks` and `albumTracks`. Pass the signal to each request when a
single operation reads multiple libraries or pages. Check it before starting
the next page and after consuming a response body. Keep each page's network
timeout active. Leaving a shelf ends its reads without revoking the open
book, changing the playback queue or stopping progress reports.

`presentation`, `fetchPage`, `libraryPage`, `libraryFilters` and `searchCatalog`
also take an optional final abort signal. Propagate it to all reads for that
operation, including recommendation groups, filter lookups and follow-up
requests for missing fields. A cancelled layout must never publish a new
revision. Cancellation of one page leaves its other shelves usable. When a
filter editor and a grid share a lookup, the host releases the source request
once both have left.

The guide passes the same optional final signal to `listChannels`,
`listFavoriteChannels`, `listChannelTags`, `guideRange`, `epgGrid`,
`programDetails`, `listSuggestedPrograms`, `listRecordings`,
`recordingForProgram`, `listRecordingTimers`, `recordingTimer` and
`recordingDefaults`. Stop follow-up page, channel and timer lookups on
cancellation. Release parallel requests if a required response fails.
Leaving a recording editor cancels its preview. Submitted changes and open
tuners have independent lifetimes.

For fixed series recordings, set `seriesTimeBasis` to `utc` when the recorder
matches the original UTC weekday and time or lets the user choose UTC days.
Use `utc-time` when it compares only the UTC time of day on every weekday.
Both UTC modes require a difference strictly below ten minutes, with no
wrap at midnight. Set `utcWindowNotice` for fixed series submissions in
these modes. Omit the basis or use `server` for other scheduling rules.

`prepareLiveChannel` takes an optional final signal for the attempt to tune.
Check it before starting a new allocation. A pending offer or allocation can
already own a tuner. Read that response with its normal timeout, release any
acquired handle on cancellation, and reject the operation. After a successful
handoff the host ends the stream through `update` with the stop event.

## Grouped suggestions

A library with a `suggestions` tab can return a complete ranked page with
`suggestionGroups`. Set `suggestionScope` to `account` if every library of the
same kind uses the same suggestions on this connection. The default scope is
the current library. A grouped page starts at zero and has no continuation.

Use `mixed` when some shelves belong to the library and others to the account.
The host requests `suggestionScope: 'library'` separately for each library and
`suggestionScope: 'account'` once for that account and library kind. Return
only the requested shelves. A caller that omits the scope gets a complete
page with both sets in the same window. Individual scopes can fail or refresh
independently. The account request carries a visible library's ID for routing.

List each card once in `entries`. Each group needs a distinct opaque `id`, a
localized `label` and an ordered `items` array of references to those cards.
Include the exact `versionId` when the card identifies an edition. A title may
appear in several groups. Within a group each reference must be unique.
Selecting a group uses the source's order and the account that supplied it.
The combined view can merge matching titles across authorized accounts.

## Library choices

Return `libraryFilters` choices for the requested account, view, parent and
tab. Resolve all pages of each facet, including `studios`, before returning.
Use the displayed company name as its label and the source's stable ID as
its value. The host combines equal labels across libraries and resolves
selections back to every matching local ID before requesting a page.

Match any selected value within one facet and all selected facets together.
When the route already fixes a studio through `studioId`, omit the studios
menu and reject requests combining that ID with a second studio selection.

Use `discFormats` for video items that can be filtered by disc structure
or image format. A source may label a DVD image as both DVD and ISO. Keep
the format independent of the file container, video codec and resolution.
Apply it to individual titles before counting and paginating the results.

## Collection grouping

Declare `collectionGrouping` for each view. With `optional`, the viewer
can choose automatic, on or off. With `ungroup`, the viewer can follow
the server policy or request individual movies. Use `server` for a fixed
server decision and `none` when the view has no grouping feature. Merged
libraries expose only the choices shared by every participating view.

An omitted `filters.groupCollections` preserves the server default.
Explicit `false` requests separate movies. Reject explicit `true` if
the server cannot force grouping. Apply the server's grouping decision
before calculating the total and the next page.

## Metadata filters

Publish `metadataFilters[tab]` for each library tab that can filter by metadata.
List supported fields as stable semantic values and localized labels. Use
`overview`, `official-rating`, `imdb`, `tmdb` and `tvdb` for the corresponding
shared fields. Namespace source-specific values to avoid cross-source matches.
Set `lock` when the tab also supports the item's metadata lock.

The host offers fields shared by all selected libraries. Every field in
`hasMetadata` must be present and every field in `missingMetadata` must be
absent. An omitted `metadataLocked` selects either state. Explicit `false`
selects unlocked items. Apply these conditions before paging and counting.
Reject conflicting, duplicate or unadvertised conditions. Return individual
matching films when a collection would hide the metadata being reviewed.

## Photo albums and individual photos

Declare `photos` and implement `browsePhotos(search, offset, albumId?, signal?)` to
offer a gallery on a playable media account. Return complete photo entries
with an authorized `imageUrl`. The viewer can open these entries directly
and retry the supplied URL if the session omits `photo(id)`. Video playback
permission is independent of gallery access.

Implement `photo(id)` for individual photo cards in home rows, catalogs or
lists. Return the requested ID. This also lets the gallery refresh an image.
A source that only resolves cards can omit both `photos` and `browsePhotos`.

## Matroska proxy settings

A source with server-managed filtering can check
`SourcePluginConnectContext.supportsMatroskaWindows` before subscribing to
configuration changes. Map the source event to `playback-settings` in
`realtime.invalidationTypes` and implement `refreshPlaybackSettings()` to
read the authenticated account's current choice. Shared socket owners only
forward the account identifier and notice type. Discard old responses on
withdrawal and recover from a missed notification on a subsequent play.
Offer windows only when the individual prepare request also sets
`supportsMatroskaWindows` and the selected original supports indexed reads.

For in-process filtering, set `matroskaWindows.windowRedirect` to `null`.
This also disallows redirects on the reader's original file ranges.
For an approved external redirect supply its absolute, canonical HTTP(S)
endpoint including the path, without query, fragment or credentials. The
source server authorizes each window and can deliver it in place. The
decoder checks redirected responses against that endpoint, keeps ordinary
ranges independent, and can continue reading the original after withdrawal.
This setting belongs to the current session. Keep it separate from optional
user-managed proxy approvals.

Declare `externalMatroskaProxy` to offer a per-profile proxy setting. The
host requires a signed-in media account with a user ID, playback permission
and the methods `prepare`, `matroskaProxyBase` and `renewMatroskaWindows`.
Read the approved base with no argument, save a base on explicit approval
and withdraw approval with `null`.

Window delivery can operate independently of this setting. Return
`rangeHeaders` with `matroskaWindows`. Omit `matroskaWindows.expiresAtMs`
when the route needs no separate ticket, even if the stream itself expires.
For a ticket, implement `renewMatroskaWindows` to verify authorization on
every read. Without this method the host keeps the original authorized URL
and omits the ticket on both preparation and stream refresh.

If a relay follows storage redirects internally, `rangeHeaders.storageOrigin`
can name a response header containing an opaque 32-byte origin ID in unpadded
base64url. Expose it through CORS on original bytes and filtered windows.
Keep the ID stable when a temporary URL rotates on the same origin. A source
without this facility can omit the field. The host checks both the visible
redirect and the reported origin before joining unversioned ranges. Resuming
an offline transfer still requires a valid HTTP file validator.

## Playback session identity

Return a nonblank `SourcePreparedStream.id` for each playback occurrence.
The host addresses reports, refreshes and release by this ID within one
account. Keep it unique across video, live TV, music and prefetched tracks
until the stop operation settles. A stream refresh keeps its current ID.
When multiple viewers share a tuner, give each playback its own ID and
manage the underlying tuner lease inside the source.

The host rejects a duplicate without stopping the existing session. A
different account can use the same provider ID independently.

## Live input diagnostics

A source may implement `liveMedia(sessionId)` for a channel already in playback.
Use its existing tuner lease, including when a receiver shares that tuner.
Return the input codec, dimensions and audio and subtitle summaries. Their
indices describe the source before encoding. Decoder selection uses its own
track map. Keep upstream paths, transport headers and lease handles private.
Drop pending results when playback stops or ownership changes. An unavailable
inspection must leave playback and decoder statistics running.

## Revisions and pages

Issue a fresh opaque revision for each presentation, scoped to the current account and presentation request. A new presentation invalidates earlier page and editor requests. Recheck the revision after asynchronous work and fail with `configuration-changed` if it is stale. Use stable section identities within a revision. One source block can expand into several visible sections. Return its origin ID where available.

Use `homeEditor(revision)` to return the complete editable order, including disabled and unrecognized blocks. Keep unrecognized settings in the source document when saving. Mark unsafe or ambiguous layouts read-only. Report the available choices and optional controls from this account's capabilities. For fixed slots, report the position's default and whether a matching explicit value resets that slot.

Return the same `SourcePresentationAccess` fields on the presentation and
its editor. Library cards and device preferences can offer actions before
the editor opens. Set `libraryOrganizationReadOnly` to prevent changes to
grouping, order, visibility and home exclusions. Each view controls its own
landing tab. Use `readOnlySettings` to keep individual settings visible when
an account cannot write them. Track synchronization requires every field
in the update to be writable. Keep local playback preferences available.
Validate the entire patch in the source before writing any part of it.

## Choices

Only advertise supported `lookups` alongside `homeCandidates`. Honor the requested group, media types, search and offset. Each result supplies an opaque value and a human-readable label. Return a continuation offset or `null` at the end. Bind choices to this editor and the account's accessible libraries.

A `saved` lookup resolves up to 32 previously selected values from the same editor and group. Validate these IDs before looking them up. Omit inaccessible entries and preserve unavailable selections on unrelated edits. Resolving a saved label must never grant permission to add an arbitrary ID. Recheck the selected values at commit time.

## Writes and cancellation

A series can expose a played toggle for individual seasons. Supply both
`played` and `canSetPlayed: true` only for a season owned by the selected
series whose ID can be passed directly to the session's `setPlayed` method.
Each action targets one season on one account. The host refreshes the series
and episodes after the write. Locally grouped episodes have no season write
target.

For a fixed layout, `replace` supplies the complete ordered list of slot choices. For a dynamic layout, `save` creates a block with an empty ID or updates an existing block by ID. A `move` index is the final zero-based position in the full editor order. Confirm the resulting order, including unknown rows. A `delete` targets a single block. Report `resetsWhenEmpty` if removing the final block restores a default layout.

Apply `updatePresentation` as a patch. Read the latest document and compare affected fields against the editor baseline before saving. Use source preconditions when available and preserve unrelated fields. Return a fresh presentation after a successful change. Reject changed preconditions and unconfirmed writes with `configuration-changed`.

The host serializes home and preference writes per account. Both methods receive an optional `AbortSignal` as argument three. Forward it to reads and writes, check it after awaits and before every side effect, including device storage. A lock, disconnect or account change can revoke an operation even when the account returns before a read completes. Never resume a revoked write. If a previous step was already committed, re-read it on the next presentation.

## Playlist reads and instant mixes

`playlistDirectory`, `collectionDirectory`, `mediaList` and `instantMix` take
an optional final abort signal. Keep it through each permission check and
membership page, including playback reviews. Preparing an instant mix or a
receiver queue is read-only. Cancelling it must leave the existing queue,
playback and independent list edits intact.

## Removing a playlist or collection

Set `canDelete` on a list only when the account can delete that list itself. Membership editing and sharing are independent permissions. Omit the flag on playback reads. The host offers this action when the source provides both methods below.

1. In `reviewListDeletion`, check the selected identity, title, kind and membership revision. Return these fields with a single-use review handle. Display paths, when present, describe the list file. Keep credentials, conditional headers and server documents private.
2. In `deleteMediaList`, match the complete confirmation to that review and consume it. Recheck access and the target before committing. Never delete the linked media. Confirm disappearance through fresh reads. If the result is uncertain, reject and require a new review. A failed response must never trigger another delete.

Both operations receive the account cancellation signal as their third argument. A later review or list edit invalidates the first confirmation. The host also discards reviews when the account is locked, replaced or disconnected.
