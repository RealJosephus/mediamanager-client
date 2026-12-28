#pragma once

#include <stdint.h>

// An instance owns one displayed service, including its network cache,
// page assembly and cell attributes. No state is shared by subtitle slots.
struct mm_vbi;
struct mm_vbi *mm_vbi_new(void);
void mm_vbi_free(struct mm_vbi *vbi);

// Page numbers are packed BCD, 0x100..0x899. Fill the returned 42-byte
// buffer with the untouched bytes following each DVB framing code.
uint8_t *mm_vbi_open_page(struct mm_vbi *vbi, int number, int region);
void mm_vbi_put_line(struct mm_vbi *vbi);
int mm_vbi_finish_page(struct mm_vbi *vbi);
int mm_vbi_open_channel(struct mm_vbi *vbi, int number);
void mm_vbi_put_pair(struct mm_vbi *vbi, unsigned first, unsigned second, double milliseconds);
int mm_vbi_finish_channel(struct mm_vbi *vbi);

// finish returns 0 (unchanged), 1 (static) or 2 (flashing). The run buffer
// contains alternating counts and straight RGBA words, valid until the next draw.
uint32_t *mm_vbi_draw_page(struct mm_vbi *vbi, int visible);
unsigned mm_vbi_run_length(struct mm_vbi *vbi);
