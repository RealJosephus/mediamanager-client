# Run the pinned font generator with the build machine's C compiler, even
# when the renderer is built for Android, iOS or tvOS.
xbmfont = executable('mm-xbmfont', 'src/xbmfont.c', native: true, install: false)
vbi_fonts = []
foreach name : ['ccfont2', 'wstfont2']
    vbi_fonts += custom_target(name, input: 'src/' + name + '.glyphs', output: name + '.xbm',
                               command: [xbmfont], feed: true, capture: true)
endforeach
vbi_threads = host_machine.system() == 'windows' ? cc.find_library('winpthread') : dependency('threads')
# Darwin SDKs provide a linker stub in the target sysroot. A static archive
# search can miss the stub or pick up the build machine's zlib instead.
caption_zlib = host_machine.system() == 'darwin' ? declare_dependency(link_args: ['-lz']) : cc.find_library('z')
dependencies += [vbi_threads, caption_zlib, dependency('libxml-2.0')]
vbi_lib = static_library('mm-vbi', vbi_fonts, files(
    'teletext.c', 'src/cache.c', 'src/caption.c', 'src/event.c', 'src/exp-gfx.c',
    'src/hamm.c', 'src/lang.c', 'src/misc.c', 'src/tables.c', 'src/teletext.c',
    'src/trigger.c', 'src/vbi.c', 'src/vps.c', 'src/wss.c'),
    include_directories: include_directories('src'),
    dependencies: vbi_threads, pic: true, install: false,
    gnu_symbol_visibility: 'hidden', override_options: ['c_std=gnu11', 'warning_level=0'],
    c_args: ['-fno-strict-aliasing', '-D_GNU_SOURCE', '-DVERSION="0.2.47"', '-DPACKAGE="zvbi"'])
sources += files('sd_broadcast.c', 'cc_sample.c', 'cc_transport.c',
                 'cc_708.c', 'caption_paint.c', 'sd_cea708.c',
                 'arib_transport.c', 'arib_charset.c', 'arib_bitmap.c',
                 'arib_decoder.c', 'sd_b24.c', 'document.c', 'ttml.c', 'sami.c',
                 'tx3g.c', 'demux_document.c', 'sd_documents.c', 'document_render.c')
