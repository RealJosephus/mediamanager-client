#pragma once

#include <stdbool.h>
#include <stdint.h>

typedef struct MMIosPlayer MMIosPlayer;
bool mm_ios_set_network_proxy(const char * _Nonnull settings);
bool mm_ios_system_network_proxy(void);
const char * _Nonnull mm_ios_network_proxy_bridge(void);
const char * _Nonnull mm_ios_network_proxy_realm(void);
MMIosPlayer * _Nullable mm_ios_player_create(void * _Nonnull metalLayer, bool allowSoftware);
void mm_ios_player_set_mask_directory(MMIosPlayer * _Nonnull player, const char * _Nonnull path);
bool mm_ios_player_open(MMIosPlayer * _Nonnull player, const char * _Nonnull path, double seconds, bool paused);
bool mm_ios_player_open_media(MMIosPlayer * _Nonnull player, const char * _Nonnull path, double seconds, bool paused, bool protectedContent, const char * _Nonnull referrer, const char * _Nonnull sourcePluginId, const char * _Nonnull localRecovery);
bool mm_ios_player_seek(MMIosPlayer * _Nonnull player, double seconds);
// 1 applied, 0 obsolete revision, -1 playback error.
int32_t mm_ios_player_seek_track(MMIosPlayer * _Nonnull player, uint64_t revision, double seconds);
bool mm_ios_player_set_paused(MMIosPlayer * _Nonnull player, bool paused);
bool mm_ios_player_can_output_samples(MMIosPlayer * _Nonnull player);
char * _Nullable mm_ios_player_tracks(MMIosPlayer * _Nonnull player);
bool mm_ios_player_select_track(MMIosPlayer * _Nonnull player, uint64_t revision, bool subtitle, uint32_t id);
bool mm_ios_player_select_rendition(MMIosPlayer * _Nonnull player, uint64_t revision, uint32_t id);
bool mm_ios_player_update_foreground_mask(MMIosPlayer * _Nonnull player, uint64_t revision, const char * _Nonnull update);
char * _Nullable mm_ios_playback_filter(MMIosPlayer * _Nonnull player, uint64_t revision, const char * _Nonnull request);
char * _Nullable mm_ios_timeline_preview(MMIosPlayer * _Nonnull player, uint64_t revision, const char * _Nonnull request);
bool mm_ios_player_set_video_shaders(MMIosPlayer * _Nonnull player, uint64_t revision, const char * _Nonnull selection, const char * _Nonnull cache);
bool mm_ios_player_set_level(MMIosPlayer * _Nonnull player, uint64_t revision, const char * _Nonnull key, double value);
bool mm_ios_player_track_delay(MMIosPlayer * _Nonnull player, uint64_t revision, bool subtitle, double milliseconds);
bool mm_ios_player_library_video(MMIosPlayer * _Nonnull player, uint64_t revision, const char * _Nonnull url);

bool mm_ios_player_music_queue(MMIosPlayer * _Nonnull player, uint64_t revision, const char * _Nonnull url, double gain_db, const char * _Nonnull sourcePluginId);
char * _Nullable mm_ios_player_library_audio(MMIosPlayer * _Nonnull player, uint64_t revision, const char * _Nonnull url);
int32_t mm_ios_player_subtitle_control(MMIosPlayer * _Nonnull player, uint64_t revision, const char * _Nonnull request);
uint32_t mm_ios_player_add_remote_subtitle(MMIosPlayer * _Nonnull player, uint64_t revision,
    const char * _Nonnull source, const char * _Nonnull title, const char * _Nonnull language);
bool mm_ios_player_set_sample_output(MMIosPlayer * _Nonnull player, void * _Nullable layer);
char * _Nullable mm_ios_player_snapshot(MMIosPlayer * _Nonnull player, bool statistics);
void mm_ios_player_free_string(char * _Nonnull value);
void mm_ios_player_destroy(MMIosPlayer * _Nonnull player);
