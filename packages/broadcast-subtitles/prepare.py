"""Prepare libzvbi's caption decoder for the pinned mpv source tree."""

import json
from pathlib import Path
import shutil
import subprocess
import sys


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
    for name in ("teletext.c", "mm_vbi.h", "meson.build", "sd_broadcast.c", "teletext_lavf.inc",
                 "cc_sample.c", "cc_sample.h", "cc_transport.c", "cc_transport.h", "cc_lavf.inc",
                 "cc_708.c", "cc_708.h", "sd_cea708.c", "caption_paint.c", "caption_paint.h"):
        shutil.copyfile(Path(__file__).with_name(name), folder / name)


if __name__ == "__main__":
    prepare(Path(sys.argv[1]).resolve())
