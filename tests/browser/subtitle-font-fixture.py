import sys
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTCollection


def build_font(bold):
    builder = FontBuilder(1000, isTTF=True)
    builder.setupGlyphOrder([".notdef", "space", "A"])
    glyphs = {}
    for name in builder.font.getGlyphOrder():
        pen = TTGlyphPen(None)
        if name == "A":
            width = 720 if bold else 360
            pen.moveTo((30, 0))
            pen.lineTo((30, 700))
            pen.lineTo((width, 700))
            pen.lineTo((width, 0))
            pen.closePath()
        glyphs[name] = pen.glyph()
    builder.setupCharacterMap({32: "space", 65: "A"})
    builder.setupGlyf(glyphs)
    builder.setupHorizontalMetrics({name: (800, 30) for name in glyphs})
    builder.setupHorizontalHeader(ascent=800, descent=-200)
    style = "Bold Italic" if bold else "Regular"
    builder.setupNameTable({"familyName": "Caption Fixture", "styleName": style,
                            "fullName": "Caption Fixture " + style, "psName": "CaptionFixture-" + style.replace(" ", "")})
    builder.setupOS2(sTypoAscender=800, sTypoDescender=-200, usWinAscent=800, usWinDescent=200,
                     usWeightClass=700 if bold else 400, fsSelection=0x21 if bold else 0x40)
    builder.setupPost()
    builder.font["head"].macStyle = 3 if bold else 0
    builder.font["head"].created = builder.font["head"].modified = 3800000000
    builder.font.recalcTimestamp = False
    return builder.font


collection = TTCollection()
collection.fonts = [build_font(False), build_font(True)]
collection.save(sys.argv[1])
collection.fonts[0].save(sys.argv[1] + ".ttf")
collection.fonts[1].save(sys.argv[1] + ".bold.ttf")
