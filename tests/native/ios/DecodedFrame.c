#include "DecodedFrame.h"
#include "../../../apps/tauri/mobile/ios/VideoToolboxSample.h"
#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavutil/hwcontext.h>
#include <VideoToolbox/VideoToolbox.h>
#include <stdio.h>

static enum AVPixelFormat select_videotoolbox(AVCodecContext *context, const enum AVPixelFormat *formats) {
    for (const enum AVPixelFormat *format = formats; *format != AV_PIX_FMT_NONE; ++format) {
        if (*format == AV_PIX_FMT_VIDEOTOOLBOX) return *format;
    }
    return AV_PIX_FMT_NONE;
}

CMSampleBufferRef MMDecodeFixtureFrame(const char *path) {
    av_log_set_level(AV_LOG_VERBOSE);
    fprintf(stderr, "VideoToolbox reports an AVC hardware decoder: %s\n",
            VTIsHardwareDecodeSupported(kCMVideoCodecType_H264) ? "yes" : "no");
    AVFormatContext *input = NULL;
    AVCodecContext *decoder = NULL;
    AVPacket *packet = av_packet_alloc();
    AVFrame *frame = av_frame_alloc();
    CMSampleBufferRef sample = NULL;
    int result = AVERROR(ENOMEM);
    if (!packet || !frame) goto done;
    result = avformat_open_input(&input, path, NULL, NULL);
    if (result < 0 || (result = avformat_find_stream_info(input, NULL)) < 0) goto done;
    const AVCodec *codec = NULL;
    int stream = av_find_best_stream(input, AVMEDIA_TYPE_VIDEO, -1, -1, &codec, 0);
    if (stream < 0) { result = stream; goto done; }
    decoder = avcodec_alloc_context3(codec);
    if (!decoder) { result = AVERROR(ENOMEM); goto done; }
    result = avcodec_parameters_to_context(decoder, input->streams[stream]->codecpar);
    if (result < 0) goto done;
    decoder->pkt_timebase = input->streams[stream]->time_base;
    decoder->get_format = select_videotoolbox;
    result = av_hwdevice_ctx_create(&decoder->hw_device_ctx, AV_HWDEVICE_TYPE_VIDEOTOOLBOX, NULL, NULL, 0);
    if (result < 0 || (result = avcodec_open2(decoder, codec, NULL)) < 0) goto done;
    for (;;) {
        result = av_read_frame(input, packet);
        if (result == AVERROR_EOF) {
            result = avcodec_send_packet(decoder, NULL);
        } else if (result >= 0) {
            if (packet->stream_index != stream) { av_packet_unref(packet); continue; }
            result = avcodec_send_packet(decoder, packet);
            av_packet_unref(packet);
        }
        if (result < 0) break;
        result = avcodec_receive_frame(decoder, frame);
        if (result != AVERROR(EAGAIN)) break;
    }
    if (result < 0) goto done;
    sample = MMCreateVideoToolboxSample(frame, decoder->pkt_timebase);
    if (!sample || CMSampleBufferGetImageBuffer(sample) != (CVImageBufferRef)frame->data[3]) {
        if (sample) CFRelease(sample);
        sample = NULL;
        result = AVERROR_INVALIDDATA;
    }
done:
    if (result < 0) fprintf(stderr, "VideoToolbox fixture decode: %s\n", av_err2str(result));
    av_frame_free(&frame);
    av_packet_free(&packet);
    avcodec_free_context(&decoder);
    avformat_close_input(&input);
    return sample;
}
