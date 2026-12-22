// SPDX-License-Identifier: GPL-3.0-or-later
// Included by demux.c. Packet lists, timestamp offsets and Cues publication
// all use the demux lock. Readers leave it holding only their own packet.

static double preview_time(struct demux_packet *p)
{
    return p->pts == MP_NOPTS_VALUE ? p->dts : p->pts;
}

static bool preview_key(struct demux_packet *p)
{
    return p && p->keyframe && !p->is_wrapped_avframe && !p->is_cached &&
           !p->segmented && p->len && p->len <= 4 * 1024 * 1024 &&
           preview_time(p) != MP_NOPTS_VALUE && isfinite(preview_time(p));
}

static void preview_remember(struct demux_internal *in, struct sh_stream *stream,
                             struct demux_packet *packet)
{
    if (in->timeline.disabled || stream->type != STREAM_VIDEO || stream->image || !preview_key(packet))
        return;

    // Keep references for recent playback even on local media, where mpv may
    // release packets immediately after decoding. Do not retain oversized GOPs.
    struct timeline_cache *cache = &in->timeline;
    size_t bytes = demux_packet_estimate_total_size(packet);
    const size_t budget = 8 * 1024 * 1024;
    if (bytes > budget)
        return;

    struct demux_packet *copy = demux_copy_packet(in->packet_pool, packet);
    if (!copy)
        return;
    talloc_steal(in, copy);
    while (cache->used >= MP_ARRAY_SIZE(cache->recent) ||
           cache->bytes > budget - bytes) {
        cache->bytes -= cache->recent[0].bytes;
        free_demux_packet(cache->recent[0].packet);
        cache->used--;
        memmove(cache->recent, cache->recent + 1,
                cache->used * sizeof(cache->recent[0]));
    }
    cache->recent[cache->used].packet = copy;
    cache->recent[cache->used].bytes = bytes;
    cache->recent[cache->used].stream = stream->index;
    cache->used++;
    cache->bytes += bytes;
}

void timeline_publish_cues(struct demuxer *d, const mkv_index_t *index,
                           size_t count, int64_t scale_ns)
{
    if (d->in->timeline.disabled || !count || scale_ns <= 0)
        return;
    // Unordered indexes remain available to mpv for ordinary seeking.
    for (size_t i = 1; i < count; ++i) {
        if (index[i].timecode < index[i - 1].timecode)
            return;
    }
    struct demux_internal *in = d->in;
    mp_mutex_lock(&in->lock);
    in->timeline.index = index;
    in->timeline.count = count;
    in->timeline.scale_ns = scale_ns;
    mp_mutex_unlock(&in->lock);
}

static const mkv_index_t *preview_cue(struct timeline_cache *cache, int track, double time)
{
    size_t left = 0, right = cache->count;
    while (left < right) {
        size_t mid = left + (right - left) / 2;
        if (cache->index[mid].timecode * (double)cache->scale_ns / 1e9 <= time)
            left = mid + 1;
        else
            right = mid;
    }
    for (size_t steps = 0; left && steps < 4096; ++steps) {
        const mkv_index_t *cue = &cache->index[--left];
        if (cue->tnum == track)
            return cue;
    }
    return NULL;
}

struct timeline_sample timeline_snapshot(struct sh_stream *stream, double time)
{
    struct timeline_sample result = {0};
    struct demux_stream *ds = stream->ds;
    struct demux_internal *in = ds->in;
    mp_mutex_lock(&in->lock);
    struct timeline_cache *cache = &in->timeline;
    time -= in->ts_offset;
    // mpv subtracts CodecDelay when it publishes packet timestamps. Cues
    // retain their raw segment ticks, as does the block in the probe.
    const double delay = stream->timeline_codec_delay;
    const mkv_index_t *cue = preview_cue(cache, stream->demuxer_id, time + delay);
    if (cue && cue->timecode >= 0 && in->stream_size > 0 &&
        cue->filepos > 0 && cue->filepos < (uint64_t)in->stream_size) {
        result.offset = cue->filepos;
        result.etag = cache->etag;
        result.modified = cache->modified;
        result.size = in->stream_size;
        result.track = cue->tnum;
        result.ticks = cue->timecode;
        result.relative = cue->relative;
    }

    struct demux_packet *best = NULL;
    double best_time = MP_NOPTS_VALUE;
    double minimum = result.offset ? result.ticks * (double)cache->scale_ns / 1e9 - delay - 0.001
                                   : time - 15.0;
    for (int i = cache->used - 1; i >= 0; --i) {
        if (cache->recent[i].stream != stream->index)
            continue;
        struct demux_packet *p = cache->recent[i].packet;
        double pts = preview_time(p);
        if (pts >= minimum && pts <= time + 0.001 && pts > best_time) {
            best = p;
            best_time = pts;
        }
    }

    // The seek index may span more packets than our bounded history. Never
    // advance a reader or perform disk I/O while taking this snapshot.
    for (int n = 0; n < in->num_ranges; n++) {
        struct demux_cached_range *r = in->ranges[n];
        if (ds->index >= r->num_streams)
            continue;
        struct demux_queue *q = r->streams[ds->index];
        if (!q || !q->head || !q->tail)
            continue;
        if ((r->seek_start != MP_NOPTS_VALUE && time >= r->seek_start &&
             r->seek_end != MP_NOPTS_VALUE && time <= r->seek_end) ||
            (preview_time(q->head) != MP_NOPTS_VALUE &&
             time >= preview_time(q->head) && time <= preview_time(q->tail))) {
            result.buffered = true;
            struct demux_packet *p = find_seek_target(q, time, 0);
            if (preview_key(p) && preview_time(p) > best_time &&
                preview_time(p) <= time + 0.001) {
                best = p;
                best_time = preview_time(p);
            }
        }
    }
    if (best) {
        result.buffered = true;
        result.packet = demux_copy_packet(in->packet_pool, best);
    }
    mp_mutex_unlock(&in->lock);
    return result;
}
