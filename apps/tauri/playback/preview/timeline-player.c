// SPDX-License-Identifier: GPL-3.0-or-later
#include <math.h>
#include <string.h>

#include <libavformat/avio.h>
#include <libavutil/avstring.h>
#include <libavutil/dict.h>
#include <libavutil/mem.h>
#include <libavutil/opt.h>

#include "common/av_common.h"
#include "common/common.h"
#include "common/playlist.h"
#include "demux/demux.h"
#include "demux/mm-timeline.h"
#include "demux/stheader.h"
#include "input/cmd.h"
#include "misc/path_utils.h"
#include "misc/thread_tools.h"
#include "osdep/timer.h"
#include "player/command.h"
#include "player/core.h"
#include "stream/stream.h"
#include "timeline-block.h"
#include "timeline-decode.h"

struct preview_io {
    struct mp_cancel *cancel;
    double deadline;
};

static int interrupted(void *opaque)
{
    struct preview_io *io = opaque;
    return mp_cancel_test(io->cancel) || mp_time_sec() >= io->deadline;
}

static bool is_http(const char *url)
{
    return url && (av_stristart(url, "http://", NULL) || av_stristart(url, "https://", NULL));
}

// An origin can replace the movie without changing its length. Compare
// response headers locally, without echoing any metadata on a second URL.
static bool same_revision(AVIOContext *input, const char *option, const char *expected)
{
    uint8_t *actual = NULL;
    bool match = av_opt_get(input, option, AV_OPT_SEARCH_CHILDREN, &actual) >= 0 &&
                 (expected ? *expected != '\001' && actual && !strcmp((const char *)actual, expected)
                           : !actual || !*actual);
    av_free(actual);
    return match;
}

static AVPacket *read_cue(const struct timeline_sample *sample, const char *path,
                          AVDictionary **options, struct preview_io *io, bool *failed)
{
    const bool remote = is_http(path);
    const int64_t start = sample->offset;
    const int length = MPMIN(sample->size - start, 512 * 1024);
    if (length <= 0 || !path || interrupted(io))
        return NULL;
    if (remote) {
        av_dict_set(options, "protocol_whitelist", "http,https,tls,tcp,httpproxy", 0);
        av_dict_set_int(options, "offset", start, 0);
        av_dict_set_int(options, "end_offset", start + length, 0);
        av_dict_set_int(options, "mm_preview_size", sample->size, 0);
        av_dict_set(options, "max_redirects", "0", 0);
        av_dict_set(options, "reconnect", "0", 0);
        av_dict_set(options, "reconnect_at_eof", "0", 0);
        av_dict_set(options, "reconnect_on_network_error", "0", 0);
        av_dict_set(options, "reconnect_on_http_error", NULL, 0);
        av_dict_set(options, "multiple_requests", "0", 0);
        av_dict_set(options, "timeout", "800000", 0);
        av_dict_set(options, "rw_timeout", "800000", 0);
    } else {
        av_dict_set(options, "protocol_whitelist", "file", 0);
    }

    AVIOInterruptCB cb = { .callback = interrupted, .opaque = io };
    AVIOContext *input = NULL;
    AVPacket *packet = NULL;
    uint8_t *bytes = av_malloc(length);
    *failed = true;
    if (!bytes || avio_open2(&input, path, AVIO_FLAG_READ, &cb, options) < 0 ||
        av_dict_get(*options, "mm_preview_size", NULL, 0))
        goto done;
    if (remote && (!same_revision(input, "mm_response_etag", sample->etag) ||
                   !same_revision(input, "mm_response_modified", sample->modified)))
        goto done;
    if (!remote && (avio_size(input) != sample->size ||
                    avio_seek(input, start, SEEK_SET) != start))
        goto done;
    if (avio_read(input, bytes, length) != length || interrupted(io))
        goto done;
    *failed = false;
    struct preview_span frame = preview_block((struct preview_span){bytes, length},
                                               sample->track, sample->ticks, sample->relative);
    if (frame.size) {
        packet = av_packet_alloc();
        if (packet && av_new_packet(packet, frame.size) >= 0) {
            memcpy(packet->data, frame.data, frame.size);
            packet->flags |= AV_PKT_FLAG_KEY;
        } else {
            av_packet_free(&packet);
        }
    }

done:
    avio_closep(&input);
    av_free(bytes);
    return packet;
}

void cmd_timeline_preview(void *context)
{
    struct mp_cmd_ctx *cmd = context;
    struct MPContext *mpctx = cmd->mpctx;
    struct track *track = mpctx->current_track[0][STREAM_VIDEO];
    const int64_t entry = cmd->args[0].v.i64;
    const double seconds = cmd->args[1].v.d;
    const bool probe = cmd->args[2].v.b;
    struct mp_cancel *cancel = cmd->abort->cancel;
    cmd->success = false;
    if (mp_cancel_test(cancel) || !isfinite(seconds) || seconds < 0 ||
        !mpctx->playing || mpctx->playing->id != entry || !mpctx->demuxer ||
        mpctx->opts->foreground_mask_protected || !track || !track->stream ||
        track->demuxer != mpctx->demuxer || track->image || track->attached_picture ||
        !track->selected || !track->stream->codec)
        return;

    // Snapshot everything needed by the worker before releasing the player.
    // No path, HTTP header, keyframe or decoder state crosses the UI bridge.
    int tid = track->user_tid;
    struct timeline_sample sample = timeline_snapshot(track->stream, seconds);
    AVCodecParameters *par = mp_codec_params_to_av(track->stream->codec);
    int rotation = track->stream->codec->rotate;
    const char *name = mpctx->demuxer->filename;
    char *path = NULL;
    AVDictionary *options = NULL;
    if (name && sample.offset && !sample.buffered &&
        (!sample.etag || *sample.etag != '\001') &&
        (!sample.modified || *sample.modified != '\001') &&
        (sample.relative == UINT64_MAX || sample.relative < 512 * 1024 - 5)) {
        if (is_http(name)) {
            path = talloc_strdup(NULL, name);
            if (probe) {
                if (sample.etag)
                    sample.etag = talloc_strdup(path, sample.etag);
                if (sample.modified)
                    sample.modified = talloc_strdup(path, sample.modified);
                mp_setup_av_network_options(&options, NULL, mpctx->global, mpctx->log);
            }
        } else if (mp_path_is_absolute(bstr0(name))) {
            path = talloc_strdup(NULL, name);
        } else {
            path = mp_file_url_to_filename(NULL, bstr0(name));
            if (path && !mp_path_is_absolute(bstr0(path)))
                TA_FREEP(&path);
        }
    }

    mp_core_unlock(mpctx);
    struct preview_io io = { .cancel = cancel, .deadline = mp_time_sec() + 0.8 };
    bool failed = false;
    char *image = NULL;
    if (sample.packet) {
        AVPacket *packet = av_packet_alloc();
        if (packet) {
            mp_set_av_packet(packet, sample.packet, NULL);
            image = timeline_decode(par, packet, rotation, cancel);
            mp_free_av_packet(&packet);
        }
        free_demux_packet(sample.packet);
    } else if (path && probe && par) {
        AVPacket *packet = read_cue(&sample, path, &options, &io, &failed);
        if (packet)
            image = timeline_decode(par, packet, rotation, cancel);
        av_packet_free(&packet);
        if (interrupted(&io))
            failed = true;
    }
    const char *status = failed ? "failed" : path && !probe ? "probe" : "empty";
    avcodec_parameters_free(&par);
    av_dict_free(&options);
    talloc_free(path);
    mp_core_lock(mpctx);

    track = mpctx->current_track[0][STREAM_VIDEO];
    if (mp_cancel_test(cancel) || !mpctx->playing || mpctx->playing->id != entry ||
        !track || track->user_tid != tid || mpctx->opts->foreground_mask_protected) {
        talloc_free(image);
        return;
    }
    if (failed)
        TA_FREEP(&image);
    cmd->result = (mpv_node){ .format = MPV_FORMAT_STRING,
                              .u.string = image ? image : talloc_strdup(NULL, status) };
    cmd->success = true;
}
