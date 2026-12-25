# Desktop media extraction

A source that resolves media pages can request one metadata lookup through
`context.extractMedia(url)` during connection, restore or an operation on its
session. Declare `sidecarProcess` in `requiredHostCapabilities` and either
`urlResolver` or `streamExtractor` in `sourceCapabilities`. Keep the site's
format selection and URL renewal logic inside the provider.

Install a trusted yt-dlp compatible executable separately on the desktop.
Before starting the client, set `MM_MEDIA_EXTRACTORS` to a JSON object mapping
each approved provider ID to its absolute executable path. To use the bundled
`source-yt-dlp` provider on Linux, for example, set the following value.

```json
{"source-yt-dlp":"/opt/media/bin/yt-dlp"}
```

On Windows use an absolute path to an .exe file. Keep this configuration and
the executable outside plugin packages. The desktop checks the installed
manifest and configured file before enabling a provider. The service is
unavailable on mobile, TV and in the browser.

Enable the provider in Sources. Add a connection with an allowed site or
folder URL and one video page under it. Paste another full page URL in Search
and choose the matching connection to open it. This explicit action calls
`resolveMediaLink`. The client checks both the origin and the path boundary
before forwarding the address. It keeps addresses out of catalog text queries.
The provider keeps up to 200 recent pages and their progress in the connection's
local storage. Signing out clears them. Only use public page addresses.

The provider accepts clear on-demand videos with independently accessible
media files or a playable HLS or DASH manifest. It also reads chapters,
language tracks and external caption files. It does not import cookies from
a browser or forward arbitrary extractor headers to the media player. Sites
that require those headers, protected media, or a separate script runtime
may be unavailable.

The only plugin input is one HTTP(S) URL under its connected server path or a
declared HTTPS origin. The desktop checks the initial URL independently.
The external tool performs its own network requests, including redirects.
Only approve trusted tools and providers. The client supplies a fixed argument
list requesting JSON for one item with downloads, configuration files,
extension loading, JS runtimes, remote components and disk caching disabled.
The executable inherits system paths and temporary directories. The desktop
discards stderr and accepts a single JSON object up to 8 MiB within 45 seconds.
Each provider instance can run one lookup at a time, with up to four across
the application. Closing the instance cancels its pending job.

The returned object may contain signed playback URLs. Keep it in the provider
instance and avoid logging it. Use opaque quality IDs for pre-encoded variants.
Pass the new URLs and an extended expiry back from `refreshStream` with
the same playback ID, edition, quality, selected audio and protection state.
The host owns the playback clock and reports only to the originating account.

## Split audio and video

For clear, seekable direct playback on a single timeline, set the prepared
stream's `url` and `extension` to the audio-only resource. List its audio tracks
in demux order with stable indices. Give each video-only representation a
unique quality ID, and include the same ID in a preencoded quality option.
A provider can return the following fields as part of its prepared stream.

```ts
{
  url: audioUrl, extension: 'flac', hasAudio: true,
  audioTracks: [{ index: 0 }], audioIndices: [0], audioIndex: 0,
  selectedQualityId: 'hd',
  qualities: [
    { id: 'hd', label: '1080p', original: false, deliveryKind: 'preencoded' },
    { id: 'sd', label: '480p', original: false, deliveryKind: 'preencoded' },
  ],
  separateVideo: [
    { qualityId: 'hd', url: hdVideoUrl, extension: 'mp4' },
    { qualityId: 'sd', url: sdVideoUrl, extension: 'mp4' },
  ],
}
```

Video URLs must use HTTPS or share the audio URL's HTTP origin. All resources
must support seeking without extra authorization headers. Do not mix these
variants with external audio files or Matroska windows. The player switches
between these videos locally. Other quality options still use the provider's
selection callback. On renewal, return fresh URLs for every video and keep
the originally negotiated selection. The player restores the viewer's last
confirmed local choice.
