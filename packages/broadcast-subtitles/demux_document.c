// SPDX-License-Identifier: GPL-3.0-or-later
#include <ctype.h>
#include <math.h>
#include <stdint.h>
#include <string.h>

#include "common/common.h"
#include "demux/demux.h"
#include "demux/packet.h"
#include "demux/stheader.h"
#include "misc/charset_conv.h"
#include "mpv_talloc.h"
#include "stream/stream.h"
#include "document.h"

// A sidecar is one document, not a byte stream per selected language.
// Keep a single refcounted packet and re-emit references on track switches.
struct file {
    struct demux_packet *source;
    unsigned next, tracks;
};

static const char *encoding(const char *text, char name[64], bool sami)
{
    const char *field = strstr(text, sami ? "charset" : "encoding");
    if (field) {
        field += sami ? 7 : 8;
        while (*field && isspace((unsigned char)*field)) field++;
        if (*field == '=') {
            field++;
            while (*field && (*field == '"' || *field == '\'' || isspace((unsigned char)*field))) field++;
            size_t n = strspn(field, "abcdefghijklmnopqrstuvwxyz0123456789_-.");
            if (n > 0 && n < 64) {
                memcpy(name, field, n);
                name[n] = 0;
                return name;
            }
        }
    }
    if (sami && (strstr(text, "lang:ko") || strstr(text, "lang: ko") || strstr(text, ".krcc")))
        return "CP949";
    return "auto";
}

static int open_file(struct demuxer *demuxer, enum demux_check check)
{
    if (check == DEMUX_CHECK_UNSAFE)
        return -1;
    struct stream *stream = demuxer->stream;
    uint8_t bytes[8192];
    int n = stream_read_peek(stream, bytes, 128);
    if (n < 4)
        return -1;
    bool wide = (bytes[0] == 255 && bytes[1] == 254) || (bytes[0] == 254 && bytes[1] == 255);
    int start = wide ? 2 : !memcmp(bytes, "\xef\xbb\xbf", 3) ? 3 : 0;
    int pos = start;
    while (pos < n && (isspace(bytes[pos]) || (wide && !bytes[pos]))) pos++;
    if (pos == n || bytes[pos] != '<')
        return -1;

    n = stream_read_peek(stream, bytes, sizeof(bytes));
    char probe[sizeof(bytes) + 1];
    size_t written = 0;
    for (int i = start; i < n; i++)
        if (bytes[i]) probe[written++] = tolower(bytes[i]);
    probe[written] = 0;
    const char *root = strstr(probe, "<sami");
    bool sami = root && (isspace((unsigned char)root[5]) || root[5] == '>');
    if (!sami && !strstr(probe, "<tt ") && !strstr(probe, "<tt\n") && !strstr(probe, ":tt ") &&
        !strstr(probe, "/ns/ttml") && !strstr(probe, "/ttaf1"))
        return -1;

    struct file *p = talloc_zero(demuxer, struct file);
    bstr data = stream_read_complete(stream, p, MM_DOC_MAX);
    if (!data.start)
        return -1;
    void *allocation = data.start;
    if (!wide && !mm_doc_utf8(data.start, data.len)) {
        char label[64];
        const char *cp = mp_charset_guess(p, demuxer->log, data, encoding(probe, label, sami), 0);
        if (!cp || mp_charset_is_utf8(cp))
            return -1;
        bstr conv = mp_iconv_to_utf8(demuxer->log, data, cp, 0);
        if (!conv.start)
            return -1;
        if (conv.start != data.start)
            talloc_steal(allocation, conv.start);
        data = conv;
    }
    struct mm_document *doc = sami ? mm_sami(data.start, data.len) : mm_ttml(data.start, data.len);
    if (!doc)
        return -1;
    p->source = new_demux_packet_from(demuxer->packet_pool, data.start, data.len);
    talloc_free(allocation);
    if (!p->source) {
        mm_doc_free(doc);
        return -1;
    }
    p->source->pts = p->source->dts = 0;
    p->source->pos = 0;
    p->source->keyframe = true;
    p->source->sub_duration = INFINITY;
    p->tracks = doc->tracks;
    for (unsigned i = 0; i < p->tracks; i++) {
        struct sh_stream *sh = demux_alloc_sh_stream(STREAM_SUB);
        const struct mm_doc_language *language = &doc->languages[i];
        sh->codec->codec = sami ? "sami" : "ttml";
        sh->codec->codec_desc = sami ? "SAMI" : "Timed Text Markup Language";
        sh->codec->mm_document_file = true;
        sh->codec->mm_document_channel = language->channel;
        if (language->language) sh->lang = talloc_strdup(sh, language->language);
        if (language->title) sh->title = talloc_strdup(sh, language->title);
        demux_add_sh_stream(demuxer, sh);
    }
    if (doc->duration < MM_DOC_FOREVER)
        demuxer->duration = doc->duration / 1000.;
    mm_doc_free(doc);
    demuxer->priv = p;
    demuxer->seekable = true;
    demuxer->fully_read = true;
    demux_close_stream(demuxer);
    return 0;
}

static bool packet(struct demuxer *demuxer, struct demux_packet **out)
{
    struct file *p = demuxer->priv;
    if (p->next == p->tracks)
        return false;
    *out = demux_copy_packet(demuxer->packet_pool, p->source);
    if (!*out)
        return false;
    (*out)->stream = p->next++;
    (*out)->sub_duration = INFINITY;
    return true;
}

static void rewind_tracks(struct demuxer *demuxer)
{
    struct file *p = demuxer->priv;
    p->next = 0;
}

static void seek_file(struct demuxer *demuxer, double pts, int flags)
{
    (void)pts;
    (void)flags;
    rewind_tracks(demuxer);
}

static void close_file(struct demuxer *demuxer)
{
    struct file *p = demuxer->priv;
    if (p)
        free_demux_packet(p->source);
}

const demuxer_desc_t demuxer_desc_mm_documents = {
    .name = "timed-documents",
    .desc = "TTML and multichannel SAMI subtitles",
    .open = open_file,
    .read_packet = packet,
    .switched_tracks = rewind_tracks,
    .seek = seek_file,
    .close = close_file,
};
