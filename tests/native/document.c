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

static void sami(void)
{
    const char *input = "<SAMI><HEAD><SAMIParam>Metrics { Duration: 8100; }</SAMIParam>"
        "<STYLE><!-- P { font-size: 18pt; } .en { Name: EnglishVoice; lang:en; color:red; }"
        ".fr { Name: FrenchVoice; lang:fr; color:#00ffff } #Source {font-size:12pt} --></STYLE></HEAD>"
        "<BODY><SYNC START=0><P class=FR><b>Nord</b><P ID='Source' class=En>Host"
        "<P class=en>North &amp; South<br><font color='yellow'>Line 2</font>"
        "<script>throw Error('never')</script><img src='http://invalid.test/leak'>"
        "<SYNC Start=4200><P Class=EN>&nbsp;<P Class=fr>&#160;"
        "<SYNC Start=5000 End=6200><P Class=EN>Reprise<P Class=FR>Suite"
        "<sync start=6300><p id=Source class=en>&nbsp;<p>Final &#x1f3a5;</BODY></SAMI>";
    struct mm_document *d = mm_sami((const uint8_t *)input, strlen(input));
    assert(d && d->tracks == 2 && d->duration == 8100);
    const struct mm_doc_language *a = &d->languages[0], *b = &d->languages[1];
    assert(!strcmp(a->title, "EnglishVoice") && !strcmp(a->language, "en"));
    assert(!strcmp(b->title, "FrenchVoice") && !strcmp(b->language, "fr"));
    assert(a->channel != b->channel);
    struct mm_doc_frame f;
    mm_doc_present(d, b->channel, 0, &f);
    assert(f.count == 1 && f.blocks[0]->first->font.bold);
    assert(f.blocks[0]->first->font.color == 0xff00ffff);
    assert(!strcmp(f.blocks[0]->first->text, "Nord") && !f.blocks[0]->first->next);
    mm_doc_present(d, a->channel, 4199, &f);
    assert(f.count == 2 && f.blocks[0]->speaker && f.blocks[0]->first->font.size == 32);
    assert(!strcmp(f.blocks[1]->first->text, "North & South") && f.blocks[1]->first->font.color == 0xffff0000);
    assert(!strcmp(f.blocks[1]->first->next->text, "\n") && f.blocks[1]->last->font.color == 0xffffff00);
    mm_doc_present(d, a->channel, 4200, &f);
    assert(!f.count);
    mm_doc_present(d, a->channel, 5000, &f);
    assert(f.count == 2 && f.blocks[0]->speaker && !strcmp(f.blocks[1]->first->text, "Reprise"));
    mm_doc_present(d, b->channel, 5000, &f);
    assert(f.count == 1 && !strcmp(f.blocks[0]->first->text, "Suite"));
    mm_doc_present(d, a->channel, 6200, &f);
    assert(!f.count);
    mm_doc_present(d, a->channel, 6300, &f);
    assert(f.count == 1 && !strcmp(f.blocks[0]->first->text, "Final \xf0\x9f\x8e\xa5"));
    mm_doc_present(d, b->channel, 8100, &f);
    assert(!f.count);
    mm_doc_free(d);
    const char *entities = "<sami><body><sync start=0><p>&apos;&eacute;&Alpha;&alpha;&zz;&#xD800;</body></sami>";
    d = mm_sami((const uint8_t *)entities, strlen(entities));
    assert(d && !strcmp(d->first->first->text, "'\xc3\xa9\xce\x91\xce\xb1&zz;&#xD800;"));
    mm_doc_free(d);
    const char *bad = "<sami><body><sync start=2>late<sync start=1>early</body></sami>";
    assert(!mm_sami((const uint8_t *)bad, strlen(bad)));
}

static void timed_text(void)
{
    // A, a supplementary-plane character, and the CJK character U+4E2D.
    const uint8_t header[] = {
        0, 2, 0, 0x60, 1, 0xff, 0, 0, 0, 0,
        0, 3, 0, 5, 0, 123, 0, 105,
        0, 0, 0, 0, 0, 2, 0, 18, 255, 255, 255, 255,
        0, 0, 0, 18, 'f','t','a','b', 0, 1, 0, 2, 5, 'S','e','r','i','f',
    };
    uint8_t sample[] = {
        0, 10, 0xfe, 0xff, 0, 'A', 0xd8, 0x3c, 0xdf, 0xa5, 0x4e, 0x2d,
        0, 0, 0, 22, 's','t','y','l', 0, 1, 0, 1, 0, 2, 0, 2, 7, 24, 255, 0, 0, 220,
        0, 0, 0, 12, 'h','l','i','t', 0, 2, 0, 3,
        0, 0, 0, 12, 'h','c','l','r', 0, 255, 255, 255,
        0, 0, 0, 12, 'b','l','n','k', 0, 0, 0, 1,
        0, 0, 0, 30, 'k','r','o','k', 0, 0, 0, 1, 0, 2,
            0, 0, 0, 11, 0, 1, 0, 2, 0, 0, 0, 19, 0, 2, 0, 3,
        0, 0, 0, 12, 'd','l','a','y', 0, 0, 0, 10,
        0, 0, 0, 16, 't','b','o','x', 0, 10, 0, 20, 0, 100, 0, 110,
        0, 0, 0, 9, 't','w','r','p', 1,
    };
    struct mm_tx3g_layout layout = { 200, 150, 100, 30, 20, 640, 360 };
    struct mm_document *d = mm_tx3g(header, sizeof(header), sample, sizeof(sample), layout, 2000);
    assert(d && d->count == 1 && d->width == 640 && d->height == 360);
    struct mm_doc_block *b = d->first;
    assert(b->box.x == 120 && b->box.y == 40 && b->box.w == 90 && b->box.h == 90);
    assert(b->box.writing == MM_VERTICAL_RL && b->box.wrap && b->delay == 500 && b->scroll);
    assert(!strcmp(b->first->text, "A") && !strcmp(b->last->text, "\xe4\xb8\xad"));
    assert(mm_doc_font_at(b->first, 499).visible && !mm_doc_font_at(b->first, 500).visible);
    struct mm_doc_span *middle = b->first->next;
    assert(!strcmp(middle->text, "\xf0\x9f\x8e\xa5"));
    assert(middle->font.bold && middle->font.italic && middle->font.underline && middle->font.size == 24);
    assert(!strcmp(middle->font.family, "Serif"));
    assert(mm_doc_font_at(middle, 49).color == 0xdcff0000);
    assert(mm_doc_font_at(middle, 50).color == 0xff00ffff);
    assert(mm_doc_font_at(middle, 550).color == 0xdcff0000);
    assert(mm_doc_font_at(b->last, 550).color == 0xff00ffff && b->last->font.background == 0xff00ffff);
    struct mm_doc_frame f;
    mm_doc_present(d, 0, 300, &f);
    assert(f.animate && f.positioned && f.start == 50 && f.end == 550);
    mm_doc_present(d, 0, 2000, &f);
    assert(!f.count);
    mm_doc_free(d);
    assert(!mm_tx3g(header, sizeof(header), sample, sizeof(sample) - 1, layout, 2000));
    sample[25] = 4;
    assert(!mm_tx3g(header, sizeof(header), sample, sizeof(sample), layout, 2000));
    sample[25] = 2;
    sample[8] = 0;
    assert(!mm_tx3g(header, sizeof(header), sample, sizeof(sample), layout, 2000));

    uint8_t ordinary[30] = {0, 0, 0, 0, 1, 0xff, 0, 0, 0, 0xff};
    const uint8_t line[] = {0, 2, 'H', 'i'};
    layout.left = layout.top = 0;
    d = mm_tx3g(ordinary, sizeof(ordinary), line, sizeof(line), layout, 2000);
    assert(d && !d->first->box.fill && !d->first->box.positioned);
    assert(d->first->first->font.background == 0xff000000);
    mm_doc_free(d);
    ordinary[15] = 40;
    ordinary[17] = 90;
    d = mm_tx3g(ordinary, sizeof(ordinary), line, sizeof(line), layout, 2000);
    assert(d && d->first->box.fill == 0xff000000 && d->first->box.positioned);
    assert(!d->first->first->font.background);
    mm_doc_free(d);
    ordinary[1] = 4;
    d = mm_tx3g(ordinary, sizeof(ordinary), line, sizeof(line), layout, 2000);
    assert(d && d->count == 2 && d->first->box.fill == 0xff000000);
    assert(d->first->box.w == layout.width && d->first->box.h == layout.height);
    assert(!d->first->next->box.fill && !d->first->next->first->font.background);
    mm_doc_free(d);
}

int main(void)
{
    tt();
    sami();
    timed_text();
    puts("Timed document parser tests passed.");
    return 0;
}
