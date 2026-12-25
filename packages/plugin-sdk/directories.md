# Browsable video directories

Declare `vfs` and `playback` on a source that supports personal file browsing. Its playable session implements `listDirectory`, `selectVfsVideo`, `details` and `prepare`. The host checks these together before exposing a file browser. A source may independently use `listDirectory` for administrator directory pickers.

## Listing a folder

`listDirectory(path, signal)` returns every direct child as a `SourceVfsEntry`. Resolve provider pagination in the source. Start at `/` and return absolute, decoded paths joined with a single slash. Preserve filename case and Unicode. A leaf must have a unique path and a single nonempty name. Reject dot components, control characters and separators. Encode the components once when addressing an HTTP service.

Use the optional size, modification time and revision for change detection. Keep credentials, signed links, internal provider IDs and request headers in the session. A revision must be safe to disclose. Use the cancellation signal for all listing requests.

## Selecting a video

The host groups all siblings before displaying a page. It uses the longest matching video stem, Unicode NFC and case folding. An ambiguous match stays unassigned. A companion filename can carry dot-separated language or track names. The host recognizes MKA, FLAC and DTS audio, text and bitmap subtitles, XML comments and artwork. An IDX subtitle needs a unique SUB partner. Directory-wide cover art applies only to a folder containing a single video.

The host reloads the directory and checks the chosen group before calling `selectVfsVideo(selection, signal)`. A `SourceVfsVideo` contains the video, audio files, subtitle files with optional paired data, comments and artwork. Return a stable account-local item ID for this selection. The host calls `details` with that ID and uses the ordinary playback contract for track selection, recovery and stop. Make the ID independent of listing order, URL expiry and credentials.

Recheck access, object identity and the selected version before issuing a playback URL. Resolve the matching companions through this same account. Return the actual authorized audio track order and external subtitles in `SourcePreparedStream`. Use `readDanmakuSidecar` for authorized XML. Artwork and media requests must respect the source transport policy. Reauthorize expiring URLs with `refreshStream`. Clear private bindings on disposal.

The UI receives labels, file properties, companion names and a short-lived navigation revision. It requests a listed folder or ancestor by position. The host revokes the listing on a profile lock, account change, disconnect or shutdown.

## Files without a media index

For an original video without a stream catalog, set `decoderTracks` to an object containing `audioFiles` in stable order. Each file has an authorized same-origin URL, title and format. The player reads the main stream table and opens each companion only on selection. A file with several streams expands to expose them individually.

Leave `audioIndices` and `audioTracks` empty and omit `audioIndex` and `externalAudio`. The decoder determines the audio present in the original file. Provide external subtitle indices starting at 1073741824 in both `subtitleIndices` and `externalSubtitles`. Sidecars must stay on the original origin. On renewal keep each URL's origin and path stable and replace the authorization query. Keep the same files, names, formats, languages and order. The player retains its selection across the new URLs.

For VobSub, use one entry with format `idx` for each language with cues. Set the entry URL to the IDX and `vobSub.url` to the independently authorized SUB. Number `vobSub.track` from zero in cue-bearing section order, skipping empty languages. A renewal must reauthorize both resources.
