"""Prepare libzvbi's caption decoder for the pinned mpv source tree."""

from html.entities import name2codepoint
import json
from pathlib import Path
import shutil
import subprocess
import sys


def sami_entities(folder: Path):
    # SAMI uses the HTML 4 named references plus XML's apostrophe. Keep
    # decoding independent of the target libxml2 HTML parser and version.
    with (folder / "sami_entities.h").open("w", encoding="ascii", newline="\n") as out:
        for name, code in sorted({**name2codepoint, "apos": 39}.items()):
            out.write(f'    {{"{name}", {code}}},\n')


def korean_table(folder: Path):
    # P16 in a Korean service uses the same extended EUC-KR repertoire
    # as TextDecoder. Avoid a dependency on the target's iconv locales.
    with (folder / "cc_kr.h").open("w", encoding="ascii", newline="\n") as out:
        out.write("static const uint16_t cc_kr_map[126][190] = {\n")
        for lead in range(0x81, 0xff):
            codes = []
            for trail in range(0x41, 0xff):
                try:
                    codes.append(ord(bytes((lead, trail)).decode("cp949")))
                except UnicodeDecodeError:
                    codes.append(0xfffd)
            out.write("    {" + ",".join(map(str, codes)) + "},\n")
        out.write("""};
static uint16_t cc_kr(uint8_t lead, uint8_t trail) {
    if (lead < 0x81 || lead > 0xfe || trail < 0x41 || trail > 0xfe)
        return 0xfffd;
    return cc_kr_map[lead - 0x81][trail - 0x41];
}
""")


def japanese_tables(folder: Path):
    # Leave platform locale and iconv support out of B24 character lookup.
    # JIS X 0213 includes a small number of two-scalar combinations.
    with (folder / "arib_jis.h").open("w", encoding="ascii", newline="\n") as out:
        pairs = []
        for plane, codec in enumerate(["euc_jp", "euc_jis_2004", "euc_jis_2004"]):
            out.write(f"static const uint32_t b24_jis{plane}[94][94] = {{\n")
            for lead in range(0xa1, 0xff):
                row = []
                for trail in range(0xa1, 0xff):
                    try:
                        text = (bytes([0x8f] if plane == 2 else []) + bytes([lead, trail])).decode(codec)
                    except UnicodeDecodeError:
                        text = "\ufffd"
                    if len(text) > 1:
                        pairs.append((plane, lead - 0xa1, trail - 0xa1, ord(text[1])))
                    row.append(ord(text[0]))
                out.write("    {" + ",".join(map(str, row)) + "},\n")
            out.write("};\n")
        out.write("static const uint16_t b24_combining[][4] = {\n")
        for pair in pairs:
            out.write("    {" + ",".join(map(str, pair)) + "},\n")
        out.write("};\n")


def prepare(work: Path):
    root = Path(__file__).resolve().parents[2]
    pins = json.loads((root / "apps/tauri/native-sources.json").read_bytes())
    source = work / "zvbi"
    revision = subprocess.check_output(["git", "-C", str(source), "rev-parse", "HEAD"], text=True).strip()
    if revision != pins["zvbi"]["commit"]:
        raise ValueError(f"Unexpected libzvbi revision {revision}")
    folder = work / "mpv/sub/broadcast"
    folder.mkdir(parents=True, exist_ok=True)
    shutil.copytree(source / "src", folder / "src", dirs_exist_ok=True)
    (folder / "site_def.h").write_text("/* No optional logging flags. */\n", encoding="ascii")

    # Same caption-only build as the subtitle worker. Service information
    # and local time need neither decoding nor callback delivery.
    packet = folder / "src/packet.c"
    text = packet.read_text(encoding="latin1")
    begin = text.index("\tif (designation < 2) {\n\t\t/* 8/30 format 1 */")
    end = text.index("\n\treturn TRUE;\n}\n\n/**\n * @internal", begin)
    text = text[:begin].replace('#include "packet-830.h"', "") + text[end:]
    packet.write_text(text, encoding="latin1")

    # Bitmap output is rendered to memory. Omit the PPM, XPM and PNG file
    # exporters even when the target linker cannot discard unused functions.
    graphics = folder / "src/exp-gfx.c"
    text = graphics.read_text(encoding="latin1")
    graphics.write_text(text[:text.index("/*\n *  Shared export options")], encoding="latin1")
    korean_table(folder)
    japanese_tables(folder)
    sami_entities(folder)
    for name in ("teletext.c", "mm_vbi.h", "meson.build", "sd_broadcast.c", "teletext_lavf.inc",
                 "cc_sample.c", "cc_sample.h", "cc_transport.c", "cc_transport.h", "cc_lavf.inc",
                 "cc_708.c", "cc_708.h", "sd_cea708.c", "caption_paint.c", "caption_paint.h",
                 "arib_transport.h", "arib_transport.c", "arib_charset.h", "arib_charset.c",
                 "arib_bitmap.h", "arib_bitmap.c", "arib_decoder.h", "arib_decoder.c",
                 "arib_tables.h", "sd_b24.c", "document.h", "document.c", "ttml.c",
                 "sami.c", "tx3g.c", "demux_document.c", "sd_documents.c",
                 "document_render.c", "document_render.h"):
        shutil.copyfile(Path(__file__).with_name(name), folder / name)


if __name__ == "__main__":
    if sys.argv[1] == "--sami-entities":
        sami_entities(Path(sys.argv[2]))
    else:
        prepare(Path(sys.argv[1]).resolve())
