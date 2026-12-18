"""Write original EPUB, CBZ, RAR, solid 7z and PDF fixtures for the reader."""
import binascii
import shutil
import struct
import subprocess
import sys
import tarfile
import zipfile
from pathlib import Path

root = Path(sys.argv[1]).resolve()
root.mkdir(parents=True, exist_ok=True)


def image(color):
    import zlib

    def chunk(name, data):
        return struct.pack(">I", len(data)) + name + data + struct.pack(">I", binascii.crc32(name + data))

    pixels = (b"\x00" + bytes(color) * 32) * 24
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">2I5B", 32, 24, 8, 2, 0, 0, 0)) + \
        chunk(b"IDAT", zlib.compress(pixels)) + chunk(b"IEND", b"")


pages = {"10.png": image((240, 16, 16)), "2.png": image((16, 240, 16))}
with zipfile.ZipFile(root / "pages.cbz", "w") as archive:
    for name, data in pages.items():
        archive.writestr(name, data, compress_type=zipfile.ZIP_DEFLATED)
    archive.writestr("ComicInfo.xml", b" " * 220_000)

with zipfile.ZipFile(root / "long-index.cbz", "w") as archive:
    for number in range(1, 326):
        archive.writestr(f"leaf-{number:03}.png", pages["2.png"])

with zipfile.ZipFile(root / "text.epub", "w") as archive:
    archive.writestr("mimetype", "application/epub+zip")
    archive.writestr("padding.bin", b"\x00" * 220_000)
    archive.writestr("META-INF/container.xml", """<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
      <rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>""")
    archive.writestr("book.opf", """<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uuid">
      <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uuid">reader-fixture</dc:identifier>
      <dc:title>EPUB Text</dc:title><dc:language>en</dc:language></metadata>
      <manifest><item id="first" media-type="application/xhtml+xml" href="first.xhtml"/>
      <item id="second" media-type="application/xhtml+xml" href="second.xhtml"/></manifest>
      <spine><itemref idref="first"/><itemref idref="second"/></spine></package>""")
    for name, heading in [("first.xhtml", "The first chapter"), ("second.xhtml", "The second chapter")]:
        passages = ""
        if name == "second.xhtml" and "--long-chapter" in sys.argv[2:]:
            passages = "".join(f"<p>Passage {i}. The reader follows the numbered paragraphs across several pages.</p>"
                               for i in range(1, 81))
        archive.writestr(name, f"""<html xmlns="http://www.w3.org/1999/xhtml"><head><title>{heading}</title></head>
          <body><h1>{heading}</h1><p>MediaManager <span xml:lang="ja">reader</span> <span lang="ko" style="font-family:monospace">fixture</span></p>{passages}</body></html>""", compress_type=zipfile.ZIP_DEFLATED)


def rar_header(kind, flags, body=b""):
    data = struct.pack("<BHH", kind, flags, 7 + len(body)) + body
    return struct.pack("<H", binascii.crc32(data) & 0xFFFF) + data


rar = bytearray(b"Rar!\x1a\x07\x00")
rar.extend(rar_header(0x73, 0, b"\x00" * 6))
for name, data in pages.items():
    filename = name.encode("ascii")
    fields = struct.pack("<IIBIIBBHI", len(data), len(data), 3, binascii.crc32(data), 0x50210000,
                         20, 0x30, len(filename), 0o100644)
    rar.extend(rar_header(0x74, 0x8000, fields + filename))
    rar.extend(data)
rar.extend(rar_header(0x7B, 0x4000))
(root / "pages.cbr").write_bytes(rar)

for name, data in pages.items():
    (root / name).write_bytes(data)
seven = shutil.which("7z") or shutil.which("7zz")
command = [seven, "a", "-t7z", "-ms=on", "pages.cb7"] if seven else [shutil.which("bsdtar") or "tar", "--format", "7zip", "-cf", "pages.cb7"]
subprocess.run([*command, *pages], cwd=root, check=True, stdout=subprocess.DEVNULL)
with tarfile.open(root / "pages.cbt", "w") as archive:
    for name in pages:
        archive.add(root / name, arcname=name)

pdf = bytearray(b"%PDF-1.6\n")
objects = [
    b"<< /Type /Catalog /Pages 2 0 R /Outlines 8 0 R >>",
    b"<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>",
    b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 175] /Resources << /Font << /F1 7 0 R >> >> /Contents 5 0 R >>",
    b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 175] /Resources << /Font << /F1 7 0 R >> >> /Contents 6 0 R >>",
]
for caption, color in [("The first PDF page", "0 1 0"), ("The second PDF page", "1 0 0")]:
    stream = f"{color} rg 0 0 300 175 re f 0 g BT /F1 24 Tf 20 130 Td ({caption}) Tj ET\n".encode("ascii")
    objects.append(f"<< /Length {len(stream)} >>\nstream\n".encode("ascii") + stream + b"endstream")
objects.append(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
objects.extend([
    b"<< /Type /Outlines /First 9 0 R /Last 10 0 R /Count 2 >>",
    b"<< /Title (Green page) /Parent 8 0 R /Next 10 0 R /Dest [3 0 R /Fit] >>",
    b"<< /Title (Red page) /Parent 8 0 R /Prev 9 0 R /Dest [4 0 R /Fit] >>",
])
# Unreferenced streams put bookmarks and page two in separate 64 KiB ranges.
for size in (75_000, 75_000, 70_000):
    objects.append(f"<< /Length {size} >>\nstream\n".encode("ascii") + b" " * size + b"\nendstream")
offsets = [0] * (len(objects) + 1)
for index in (1, 2, 3, 4, 5, 7, 11, 8, 9, 10, 12, 6, 13):
    obj = objects[index - 1]
    offsets[index] = len(pdf)
    pdf.extend(f"{index} 0 obj\n".encode("ascii") + obj + b"\nendobj\n")
xref = len(pdf)
pdf.extend(f"xref\n0 {len(offsets)}\n0000000000 65535 f \n".encode("ascii"))
for offset in offsets[1:]:
    pdf.extend(f"{offset:010d} 00000 n \n".encode("ascii"))
pdf.extend(f"trailer\n<< /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode("ascii"))
(root / "layout.pdf").write_bytes(pdf)
