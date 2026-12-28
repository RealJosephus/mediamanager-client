// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define MM_DOC_MAX (16 * 1024 * 1024)
#define MM_DOC_FOREVER INT64_C(9007199254740991)
#define MM_DOC_TRACKS 64
#define MM_DOC_LAYERS 256

enum mm_writing { MM_HORIZONTAL, MM_VERTICAL_RL, MM_VERTICAL_LR };
enum mm_alignment { MM_START, MM_CENTER, MM_END };

struct mm_doc_font {
    const char *family;
    uint32_t color, background, edge_color;
    float size, stretch, outline, spacing;
    bool bold, italic, underline, strike, visible, blink, combine, upright;
};

struct mm_doc_animation {
    struct mm_doc_animation *previous;
    int64_t start, end;
    unsigned mask;
    struct mm_doc_font font;
};

enum {
    MM_ANIM_COLOR = 1, MM_ANIM_BACKGROUND = 2, MM_ANIM_VISIBLE = 4,
    MM_ANIM_BOLD = 8, MM_ANIM_ITALIC = 16, MM_ANIM_SIZE = 32, MM_ANIM_UNDERLINE = 64
};

struct mm_doc_highlight {
    int64_t start, end;
    unsigned from, to;
};

struct mm_doc_karaoke {
    unsigned count;
    bool has_color;
    uint32_t color, background;
    struct mm_doc_highlight *phrases;
};

struct mm_doc_span {
    struct mm_doc_span *next;
    const char *text;
    int64_t start, end;
    struct mm_doc_font font;
    struct mm_doc_animation *animation;
    struct mm_doc_span *ruby;
    struct mm_doc_karaoke *karaoke;
    unsigned offset;
    int ruby_position; // 1 before, -1 after
};

struct mm_doc_geometry {
    float x, y, w, h;
    float padding[4];
    uint32_t fill;
    enum mm_writing writing;
    enum mm_alignment text, block;
    int z;
    float line;
    bool positioned, rtl, wrap, preserve, clip, fill_line;
};

struct mm_doc_png {
    const char *data;
    size_t bytes;
    unsigned width, height;
};

struct mm_doc_block {
    struct mm_doc_block *next;
    struct mm_doc_span *first, *last;
    struct mm_doc_geometry box;
    const struct mm_doc_png *image;
    int64_t start, end, through;
    unsigned order, channel;
    const char *region;
    bool visible, speaker;
    unsigned scroll;
    struct mm_doc_karaoke *karaoke;
    int64_t delay;
    int chars;
};

struct mm_doc_language {
    const char *name, *language, *title;
    int priority;
    unsigned channel;
};

struct mm_document {
    struct mm_doc_pool *pool;
    size_t bytes;
    bool failed;
    double width, height, cell_x, cell_y, fps, tick, subframe;
    struct mm_doc_block *first, *last, **sorted;
    unsigned count, runs, tracks;
    int64_t duration;
    struct mm_doc_language languages[MM_DOC_TRACKS];
};

struct mm_doc_frame {
    const struct mm_doc_block *blocks[MM_DOC_LAYERS];
    unsigned count;
    int64_t start, end;
    bool animate, positioned;
};

// All times in a document use milliseconds, including the exclusive end.
// Text and style storage belongs to the document, never to the XML parser.
struct mm_document *mm_doc_new(void);
void mm_doc_free(struct mm_document *doc);
void *mm_doc_alloc(struct mm_document *doc, size_t n);
const char *mm_doc_string(struct mm_document *doc, const char *s, size_t n);
struct mm_doc_geometry mm_doc_box(struct mm_document *doc);
struct mm_doc_font mm_doc_default(struct mm_document *doc);
struct mm_doc_block *mm_doc_paragraph(struct mm_document *doc, struct mm_doc_geometry box,
                                      int64_t start, int64_t end);
struct mm_doc_span *mm_doc_text(struct mm_document *doc, struct mm_doc_block *block,
                                struct mm_doc_font font, int64_t start, int64_t end,
                                const char *text, bool preserve);
bool mm_doc_finish(struct mm_document *doc);
void mm_doc_present(const struct mm_document *doc, unsigned channel,
                    int64_t at, struct mm_doc_frame *frame);
struct mm_doc_font mm_doc_font_at(const struct mm_doc_span *span, int64_t at);
bool mm_doc_color(const char *text, uint32_t *color);
bool mm_doc_utf8(const uint8_t *text, size_t len);
int mm_doc_scalar(uint32_t code, char bytes[4]);
const char *mm_doc_utf16(struct mm_document *doc, const uint8_t *text,
                         size_t size, bool little);

struct mm_document *mm_ttml(const uint8_t *bytes, size_t len);
struct mm_document *mm_sami(const uint8_t *bytes, size_t len);
struct mm_tx3g_layout {
    int width, height, left, top, timescale, video_width, video_height;
};
struct mm_document *mm_tx3g(const uint8_t *header, size_t hlen,
                            const uint8_t *packet, size_t len,
                            struct mm_tx3g_layout layout, int64_t duration);
