# Desktop media extraction

A source that resolves media pages can request one metadata lookup through
`context.extractMedia(url)` during connection, restore or an operation on its
session. Declare `sidecarProcess` in `requiredHostCapabilities` and either
`urlResolver` or `streamExtractor` in `sourceCapabilities`. Keep the site's
format selection and URL renewal logic inside the provider.

Install a trusted yt-dlp compatible executable separately on the desktop.
Before starting the client, set `MM_MEDIA_EXTRACTORS` to a JSON object mapping
each approved provider ID to its absolute executable path. A Linux installation
with a provider called `source-example` could use the following value.

```json
{"source-example":"/opt/media/bin/yt-dlp"}
```

On Windows use an absolute path to an .exe file. Keep this configuration and
the executable outside plugin packages. The desktop checks the installed
manifest and configured file before enabling a provider. The service is
unavailable on mobile, TV and in the browser.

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
