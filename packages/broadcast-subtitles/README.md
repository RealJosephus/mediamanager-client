# DVB Teletext decoder

The browser subtitle worker uses libzvbi from [zapping-vbi/zvbi](https://github.com/zapping-vbi/zvbi). The release source kit includes its Git revision, source and license notices, including COPYING.md. See `tools/release/components.json` for the upstream commit and archive digest.

Use Zig 0.14.1 and run `node packages/broadcast-subtitles/build.mjs` to replace the decoder in the client. Set `ZIG` to the compiler executable if needed. Set `ZVBI_SOURCE` to an unpacked checkout to rebuild offline or to use modified source. An unmodified downloaded source archive can also be supplied with `ZVBI_ARCHIVE`. Use `--check` to compare the resulting module with the committed bytes. Then rebuild the web client in the usual way.

The build generates both font headers with the upstream tool and links the Teletext code with single-thread synchronization for private worker memory. It omits capture devices, local time and programme identification. The wrapper formats an in-progress subtitle page at its PES presentation time, including on services that repeat one page. No browser APIs, host files or network connections are available to the decoder.

The native build runs `prepare.py` against the pinned source tree. Every page or line-21 channel has its own decoder. The FFmpeg reader identifies declared digital services from PMT descriptors or HLS renditions. It also examines timed video access units before decoding, so service discovery works with hardware video output. Raw QuickTime caption tracks share the same receiver. An input keeps at most 32 reordered samples and a compressed replay history bounded by 20 seconds, 1 MiB and 8192 entries.

Each selected digital service maintains eight caption windows, a pen per window and a delay buffer. The renderer uses the player's libass font provider for glyphs and composites premultiplied layers on the media clock. A delay cancellation can supersede a projected display without replaying characters. The Linux native check exercises both the transport and the final X11 pixels for Annex B and length-prefixed H.264.
