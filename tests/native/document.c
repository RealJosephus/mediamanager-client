// SPDX-License-Identifier: GPL-3.0-or-later
#include "document.h"
#include <assert.h>
#include <math.h>
#include <stdio.h>
#include <string.h>

#define TT "<tt xmlns='http://www.w3.org/ns/ttml' xmlns:s='http://www.w3.org/ns/ttml#styling'" \
           " xmlns:p='http://www.w3.org/ns/ttml#parameter' xml:lang='fr' " \
           " xmlns:m='http://www.smpte-ra.org/schemas/2052-1/2010/smpte-tt'"
#define PARSE(s) mm_ttml((const uint8_t *)(s), strlen(s))

static void tt(void)
{
    const char *input = TT " p:frameRate='25' p:subFrameRate='2' p:tickRate='10' s:extent='960px 540px'>"
        "<head><styling><style xml:id='base' s:fontWeight='bold' s:color='yellow'/>"
        "<style xml:id='raised' style='base' s:fontSize='110%'/></styling>"
        "<layout><region xml:id='side' s:writingMode='tbrl' s:origin='70% 8%' s:extent='20% 70%'/></layout>"
        "<metadata><m:image xml:id='logo' encoding='Base64' imagetype='PNG'>"
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
        "</m:image></metadata></head><body>"
        "<div region='side'><p begin='00:00:01:00' dur='75f' style='raised'><span>VERT"
        "<set begin='500ms' dur='1s' s:color='#ff80c080'/></span><br/><span begin='25f'>   next</span></p></div>"
        "<div begin='55t' end='85t' m:backgroundImage='#logo'/>"
        "<div begin='10s' timeContainer='seq'><p dur='500ms'>first</p>"
        "<p dur='00:00:00:12.1'>second</p></div></body></tt>";
    struct mm_document *d = PARSE(input);
    assert(d && d->count == 4 && d->tracks == 1 && d->duration == 11000);
    assert(!strcmp(d->languages[0].language, "fr"));
    struct mm_doc_frame f;
    mm_doc_present(d, 0, 1000, &f);
    assert(f.count == 1 && f.positioned && f.start == 1000 && f.end == 1500);
    const struct mm_doc_block *b = f.blocks[0];
    assert(b->box.writing == MM_VERTICAL_RL && b->box.x == 672 && b->box.w == 192);
    assert(!strcmp(b->first->text, "VERT") && !strcmp(b->last->text, "next"));
    assert(b->first->font.bold && fabs(b->first->font.size - 39.6) < 0.0001);
    assert(b->last->start == 2000 && b->last->end == 4000);
    assert(mm_doc_font_at(b->first, 1499).color == 0xffffff00);
    assert(mm_doc_font_at(b->first, 1500).color == 0x80ff80c0);
    assert(mm_doc_font_at(b->first, 2500).color == 0xffffff00);
    mm_doc_present(d, 0, 4000, &f);
    assert(!f.count && f.end == 5500);
    mm_doc_present(d, 0, 6000, &f);
    assert(f.count == 1 && f.blocks[0]->image && f.blocks[0]->image->width == 1);
    mm_doc_present(d, 0, 10500, &f);
    assert(f.count == 1 && !strcmp(f.blocks[0]->first->text, "second"));
    mm_doc_present(d, 0, 10499, &f);
    assert(f.count == 1 && !strcmp(f.blocks[0]->first->text, "first"));
    mm_doc_present(d, 0, 11000, &f);
    assert(!f.count);
    mm_doc_free(d);
    assert(!PARSE(TT "><body><div m:backgroundImage='https://invalid.test/x'/></body></tt>"));
    assert(!PARSE("<!DOCTYPE tt SYSTEM 'file:///denied'>" TT "><body><p>No</p></body></tt>"));
    assert(!PARSE(TT "><head><style xml:id='a' style='a'/></head><body><p style='a'>loop</p></body></tt>"));
    assert(!PARSE(TT "><body><p begin='nan'>invalid</p></body></tt>"));
    assert(!PARSE("<tt><body><p>Unqualified</p></body></tt>"));
    assert(!mm_doc_utf8((const uint8_t *)"\xc0\xaf", 2));
    assert(!mm_doc_utf8((const uint8_t *)"\xed\xa0\x80", 3));
    d = PARSE(TT " p:frameRate='30' p:frameRateMultiplier='1000 1001'>"
              "<body><p begin='30f' dur='60t'>caf&#xe9;</p></body></tt>");
    assert(d && d->first->start == 1001 && d->duration == 3003);
    assert(!strcmp(d->first->first->text, "caf\xc3\xa9"));
    mm_doc_free(d);
}

int main(void)
{
    tt();
    puts("Timed document parser tests passed.");
    return 0;
}
