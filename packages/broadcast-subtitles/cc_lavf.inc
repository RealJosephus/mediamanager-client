// SPDX-License-Identifier: GPL-3.0-or-later
// Included from demux_lavf.c. In-band services are separate subtitle
// streams. They use the original demuxer's timestamps, seek and data path.
#include <math.h>
#include "cc_transport.h"
#include "arib_transport.h"

struct mm_service {
    struct sh_stream *stream;
    bool selected;
    double dts;
};

struct mm_history {
    struct mm_history *next;
    double pts;
    int service;
    size_t size;
    uint8_t bytes[];
};

struct mm_lavf_cc {
    struct demuxer *demux;
    struct sh_stream *video;
    int index, width;
    AVDictionary *metadata;
    enum mm_cc_format format;
    struct mm_cc_receiver *receiver;
    struct mm_b24_receiver *b24;
    struct mm_history *management[2];
    bool mobile, seed[2];
    struct mm_service services[MM_CC_COUNT];
    struct mm_history *first, *last;
    size_t bytes;
    int count;
};

static const char *mm_cc_tag(struct mm_lavf_cc *cc, int service, const char *suffix)
{
    char key[64];
    snprintf(key, sizeof(key), "mm_cc_%d%s", service, suffix);
    const AVDictionaryEntry *e = av_dict_get(cc->metadata, key, NULL, 0);
    return e ? e->value : NULL;
}

static void mm_cc_track(struct mm_lavf_cc *cc, int id, const char *b24_lang)
{
    lavf_priv_t *priv = cc->demux->priv;
    struct sh_stream *sh = demux_alloc_sh_stream(STREAM_SUB);
    bool digital = id > MM_CC_DIGITAL;
    const char *lang = mm_cc_tag(cc, id, "");
    const char *wide = mm_cc_tag(cc, id, "_wide");
    const char *easy = mm_cc_tag(cc, id, "_easy");
    const char *name = mm_cc_tag(cc, id, "_name");
    const char *def = mm_cc_tag(cc, id, "_default");
    if (!cc->video && !lang) {
        const AVDictionaryEntry *e = av_dict_get(cc->metadata, "language", NULL, 0);
        if (e)
            lang = e->value;
    }
    sh->codec->codec = b24_lang ? "arib_caption" : digital ? "cea_708" : "eia_608";
    sh->codec->mm_cc_service = b24_lang ? 0 : id;
    sh->codec->mm_b24_service = b24_lang ? id : 0;
    sh->codec->mm_b24_mobile = cc->mobile;
    sh->codec->mm_cc_wide = !wide || !strcmp(wide, "1");
    sh->hearing_impaired_track = !b24_lang;
    sh->default_track = def && !strcmp(def, "1");
    if (cc->video) {
        sh->hls_bitrate = cc->video->hls_bitrate;
        sh->codec->duration = cc->video->codec->duration;
    } else {
        sh->ff_index = cc->index;
    }
    AVProgram *program = NULL;
    while ((program = av_find_program_from_stream(priv->avfc, program, cc->index)))
        MP_TARRAY_APPEND(sh, sh->program_ids, sh->num_program_ids, program->id);
    if (b24_lang) {
        lang = b24_lang;
        sh->title = talloc_asprintf(sh, "ARIB B24 %d", id);
    } else {
        sh->title = talloc_asprintf(sh, "%s%d%s%s%s", digital ? "SERVICE" : "CC",
            digital ? id - MM_CC_DIGITAL : id, name && *name ? " - " : "", name ? name : "",
            easy && !strcmp(easy, "1") ? " (Easy reader)" : "");
    }
    if (lang && *lang && strcmp(lang, "und") && strcspn(lang, ",") <= 35)
        sh->lang = talloc_strndup(sh, lang, strcspn(lang, ","));
    cc->services[id].stream = sh;
    cc->services[id].dts = MP_NOPTS_VALUE;
    demux_add_sh_stream(cc->demux, sh);
}

static void mm_cc_queue(struct mm_lavf_cc *cc, struct mm_history *entry)
{
    lavf_priv_t *priv = cc->demux->priv;
    if (priv->cc_pending >= 8192)
        return;
    struct mm_service *service = &cc->services[entry->service];
    struct demux_packet *dp = new_demux_packet_from(cc->demux->packet_pool, entry->bytes, entry->size);
    if (!dp)
        return;
    dp->pts = entry->pts;
    // Multiple blocks for the same service can have the same timestamp.
    // mpv uses a strictly increasing DTS to discard a reread prefix on
    // refresh. Do not disturb the presentation time to disambiguate them.
    dp->dts = service->dts = service->dts >= entry->pts
        ? nextafter(service->dts, INFINITY) : entry->pts;
    dp->stream = service->stream->index;
    dp->keyframe = true;
    dp->next = NULL;
    if (priv->cc_last)
        priv->cc_last->next = dp;
    else
        priv->cc_first = dp;
    priv->cc_last = dp;
    priv->cc_pending++;
}

static void mm_cc_discard(struct mm_lavf_cc *cc)
{
    struct mm_history *first = cc->first;
    cc->first = first->next;
    if (!cc->first)
        cc->last = NULL;
    cc->count--;
    cc->bytes -= first->size;
    talloc_free(first);
}

static void mm_cc_emit(void *opaque, int id, double pts, const uint8_t *data, size_t size)
{
    struct mm_lavf_cc *cc = opaque;
    if (!size) {
        mm_cc_track(cc, id, NULL);
        return;
    }
    // A selector may be opened after a live service's first pop-on.
    // Retain compressed commands, never decoded video or a second reader.
    while (cc->first && (cc->first->pts < pts - 20 || cc->bytes + size > 1024 * 1024 ||
                         cc->count >= 8192))
        mm_cc_discard(cc);
    struct mm_history *entry = talloc_size(cc, sizeof(*entry) + size);
    *entry = (struct mm_history){ .service = id, .pts = pts, .size = size };
    memcpy(entry->bytes, data, size);
    if (cc->last)
        cc->last->next = entry;
    else
        cc->first = entry;
    cc->last = entry;
    cc->bytes += size;
    cc->count++;
    if (cc->services[id].selected)
        mm_cc_queue(cc, entry);
}

static void mm_b24_group(void *opaque, double pts, const struct mm_b24_group *group,
                         const uint8_t *data, size_t size)
{
    struct mm_lavf_cc *cc = opaque;
    bool alternate = group->alternate;
    struct mm_history *setup = cc->management[alternate];
    if (!group->service) {
        if (setup && setup->size == size && !memcmp(data, setup->bytes, size)) {
            setup->pts = MPMIN(setup->pts, pts);
            if (!cc->seed[alternate] && cc->seed[!alternate])
                return;
        } else {
            talloc_free(setup);
            setup = cc->management[alternate] = talloc_size(cc, sizeof(*setup) + size);
            *setup = (struct mm_history){ .pts = pts, .size = size };
            memcpy(setup->bytes, data, size);
        }
        cc->seed[alternate] = false;
        cc->seed[!alternate] = true;
        for (int id = 1; id <= MM_B24_LANGS; id++) {
            const struct mm_b24_language *language = &group->languages[id - 1];
            if (language->name[0] && language->encoding < 2 && !cc->services[id].stream)
                mm_cc_track(cc, id, language->name);
            if (cc->services[id].stream)
                mm_cc_emit(cc, id, pts, data, size);
        }
    } else if (cc->services[group->service].stream && setup && setup->pts <= pts) {
        // A random access point can be between two repeats of the same
        // management group. Seed every decoder at the first new statement.
        if (cc->seed[alternate] && cc->seed[!alternate]) {
            cc->seed[alternate] = false;
            for (int id = 1; id <= MM_B24_LANGS; id++)
                if (cc->services[id].stream)
                    mm_cc_emit(cc, id, pts, setup->bytes, setup->size);
        }
        if (!cc->seed[alternate])
            mm_cc_emit(cc, group->service, pts, data, size);
    }
}

static bool mm_cc_select(struct mm_lavf_cc *cc)
{
    if (!cc)
        return false;
    bool keep = !cc->video;
    for (int id = 1; id < MM_CC_COUNT; id++) {
        struct mm_service *s = &cc->services[id];
        bool selected = s->stream && demux_stream_is_selected(s->stream);
        if (selected && !s->selected) {
            s->dts = MP_NOPTS_VALUE;
            bool first = true;
            for (struct mm_history *entry = cc->first; entry; entry = entry->next) {
                if (entry->service != id)
                    continue;
                if (first && cc->b24 && (entry->bytes[0] & 0x7c)) {
                    struct mm_history *setup = cc->management[entry->bytes[0] >> 7];
                    if (setup && setup->pts <= entry->pts) {
                        setup->service = id;
                        mm_cc_queue(cc, setup);
                    }
                }
                mm_cc_queue(cc, entry);
                first = false;
            }
        }
        s->selected = selected;
        keep |= selected;
    }
    return keep;
}

static void mm_cc_init(struct demuxer *demux, struct stream_info *info, AVStream *st)
{
    AVCodecParameters *par = st->codecpar;
    const uint8_t *extra = par->extradata;
    int size = par->extradata_size, width = 0;
    enum mm_cc_format format;
    switch (par->codec_id) {
    case AV_CODEC_ID_H264:
        format = MM_CC_H264;
        if (size >= 5 && extra[0] == 1)
            width = (extra[4] & 3) + 1;
        break;
    case AV_CODEC_ID_HEVC:
        format = MM_CC_HEVC;
        if (size >= 22 && extra[0] == 1)
            width = (extra[21] & 3) + 1;
        break;
    case AV_CODEC_ID_VVC:
        format = MM_CC_VVC;
        if (size && (extra[0] & 0xf8) == 0xf8)
            width = ((extra[0] >> 1) & 3) + 1;
        break;
    case AV_CODEC_ID_AV1: format = MM_CC_AV1; break;
    case AV_CODEC_ID_MPEG1VIDEO:
    case AV_CODEC_ID_MPEG2VIDEO: format = MM_CC_MPEG2; break;
    case AV_CODEC_ID_EIA_608:
        format = par->codec_tag == MKTAG('c', '7', '0', '8') ? MM_CC_QUICKTIME : MM_CC_TRIPLES;
        break;
    case AV_CODEC_ID_ARIB_CAPTION:
        format = MM_CC_UNKNOWN;
        break;
    default:
        return;
    }
    if (par->codec_id != AV_CODEC_ID_EIA_608 && par->codec_id != AV_CODEC_ID_ARIB_CAPTION &&
        (!info->sh || info->sh->type != STREAM_VIDEO || info->sh->attached_picture))
        return;
    struct mm_lavf_cc *cc = talloc_zero(info, struct mm_lavf_cc);
    if (par->codec_id == AV_CODEC_ID_ARIB_CAPTION) {
        cc->mobile = par->profile == AV_PROFILE_ARIB_PROFILE_C;
        cc->seed[0] = cc->seed[1] = true;
        cc->b24 = mm_b24_open(cc, mm_b24_group);
    } else {
        cc->receiver = mm_cc_open(cc, mm_cc_emit);
    }
    if (!cc->receiver && !cc->b24) {
        talloc_free(cc);
        return;
    }
    info->captions = cc;
    cc->index = st->index;
    cc->demux = demux;
    cc->format = format;
    cc->width = width;
    cc->video = info->sh;
    if (cc->video)
        cc->video->codec->mm_collect_cc = true;
    const AVDictionaryEntry *entry = NULL;
    while ((entry = av_dict_iterate(st->metadata, entry))) {
        if (!strncmp(entry->key, "mm_cc_", 6) || !strcmp(entry->key, "language"))
            av_dict_set(&cc->metadata, entry->key, entry->value, 0);
    }
    for (int service = 1; service < MM_CC_COUNT; service++)
        if (mm_cc_tag(cc, service, ""))
            mm_cc_declare(cc->receiver, service);
}

static void mm_cc_feed(struct mm_lavf_cc *cc, const AVPacket *pkt, double pts, double dts)
{
    if (!cc)
        return;
    pts = MP_PTS_OR_DEF(pts, dts);
    if (cc->b24) {
        lavf_priv_t *priv = cc->demux->priv;
        if (pkt->size > 0)
            mm_b24_push(cc->b24, MP_PTS_OR_DEF(pts, priv->caption_clock), pkt->data, pkt->size);
        return;
    }
    if (pts == MP_NOPTS_VALUE)
        return;
    dts = MP_PTS_OR_DEF(dts, pts);
    size_t size = 0;
    const uint8_t *side = av_packet_get_side_data(pkt, AV_PKT_DATA_A53_CC, &size);
    if (size && side)
        mm_cc_push(cc->receiver, MM_CC_TRIPLES, 0, pts, dts, side, size);
    else if (pkt->size > 0)
        mm_cc_push(cc->receiver, cc->format, cc->width, pts, dts, pkt->data, pkt->size);
}

static void mm_cc_probe(void *opaque, const AVPacket *packet)
{
    lavf_priv_t *priv = opaque;
    int index = packet->stream_index;
    if (index < 0 || index >= priv->num_streams)
        return;
    struct mm_lavf_cc *cc = priv->streams[index]->captions;
    if (!cc)
        return;
    AVStream *st = priv->avfc->streams[index];
    double pts = mp_pts_from_av(packet->pts, &st->time_base);
    if (cc->video && pts != MP_NOPTS_VALUE)
        priv->caption_clock = pts;
    mm_cc_feed(cc, packet, pts, mp_pts_from_av(packet->dts, &st->time_base));
}

static bool mm_cc_pop(lavf_priv_t *priv, struct demux_packet **out)
{
    struct demux_packet *dp = priv->cc_first;
    if (!dp)
        return false;
    priv->cc_first = dp->next;
    dp->next = NULL;
    if (!priv->cc_first)
        priv->cc_last = NULL;
    priv->cc_pending--;
    *out = dp;
    return true;
}

static void mm_cc_clear(lavf_priv_t *priv, bool close)
{
    priv->caption_clock = 0;
    struct demux_packet *dp;
    while (mm_cc_pop(priv, &dp))
        talloc_free(dp);
    for (int i = 0; i < priv->num_streams; i++) {
        struct mm_lavf_cc *cc = priv->streams[i]->captions;
        if (!cc)
            continue;
        while (cc->first)
            mm_cc_discard(cc);
        for (int j = 1; j < MM_CC_COUNT; j++)
            cc->services[j].dts = MP_NOPTS_VALUE;
        if (close) {
            av_dict_free(&cc->metadata);
            mm_cc_close(cc->receiver);
            mm_b24_close(cc->b24);
            priv->streams[i]->captions = NULL;
        } else {
            mm_cc_reset(cc->receiver);
            mm_b24_reset(cc->b24);
            cc->seed[0] = cc->seed[1] = true;
        }
    }
}

static void mm_cc_discover(lavf_priv_t *priv)
{
    avformat_mm_probe_packets(priv->avfc, mm_cc_probe, priv);
    // Delayed B-frame samples can contain the first declaration. Keep the
    // discovered services and B24 management, but consume each display
    // command only when the corresponding playback packet actually arrives.
    for (int i = 0; i < priv->num_streams; i++) {
        struct mm_lavf_cc *cc = priv->streams[i]->captions;
        if (cc)
            mm_cc_flush(cc->receiver);
    }
    mm_cc_clear(priv, false);
}
