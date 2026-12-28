// SPDX-License-Identifier: GPL-3.0-or-later
// Included from demux_lavf.c. Codec extradata carries paired DVB type /
// magazine and BCD page bytes in the same order as the language list.
static int teletext_page(AVCodecParameters *par, int index)
{
    if (index >= par->extradata_size / 2)
        return 0;
    uint8_t tag = par->extradata[index * 2], bcd = par->extradata[index * 2 + 1];
    if (((tag >> 3) != 2 && (tag >> 3) != 5) || (bcd & 15) > 9 || (bcd >> 4) > 9)
        return 0;
    int magazine = tag & 7;
    return ((magazine ? magazine : 8) << 8) | bcd;
}

static bool teletext_has_subtitles(AVCodecParameters *par)
{
    for (int n = 0; n < par->extradata_size / 2; n++)
        if (teletext_page(par, n))
            return true;
    return false;
}

static void split_teletext(struct sh_stream *parent, AVCodecParameters *par)
{
    const char *languages = parent->lang;
    bool seen[0x900] = {0};
    for (int n = 0; n < par->extradata_size / 2; n++) {
        const char *language = languages;
        const char *comma = languages ? strchr(languages, ',') : NULL;
        languages = comma ? comma + 1 : NULL;
        int page = teletext_page(par, n);
        if (!page || seen[page])
            continue;
        seen[page] = true;

        struct sh_stream *sh = parent;
        if (parent->codec->mm_teletext_page) {
            sh = demux_alloc_sh_stream(STREAM_SUB);
            sh->ff_index = parent->ff_index;
            sh->codec->codec = parent->codec->codec;
            sh->codec->codec_desc = parent->codec->codec_desc;
            sh->codec->native_tb_num = parent->codec->native_tb_num;
            sh->codec->native_tb_den = parent->codec->native_tb_den;
            sh->codec->duration = parent->codec->duration;
            sh->missing_timestamps = parent->missing_timestamps;
            sh->hls_bitrate = parent->hls_bitrate;
            for (int i = 0; i < parent->num_program_ids; i++)
                MP_TARRAY_APPEND(sh, sh->program_ids, sh->num_program_ids, parent->program_ids[i]);
            MP_TARRAY_APPEND(parent, parent->mm_services, parent->mm_num_services, sh);
        }
        sh->codec->mm_teletext_page = page;
        sh->title = talloc_asprintf(sh, "Teletext %03x", page);
        sh->lang = NULL;
        if (language && strcspn(language, ",") == 3 && strncmp(language, "und", 3))
            sh->lang = talloc_strndup(sh, language, 3);
        sh->hearing_impaired_track = (par->extradata[n * 2] >> 3) == 5;
    }
}

static bool services_selected(struct sh_stream *sh)
{
    for (int n = 0; sh && n < sh->mm_num_services; n++)
        if (demux_stream_is_selected(sh->mm_services[n]))
            return true;
    return false;
}
