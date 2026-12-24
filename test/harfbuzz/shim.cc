// Shapes text with HarfBuzz and reports how much of its operation budget that took, in total and per lookup.
extern "C" { extern int mt_factor; extern int mt_ops_start; extern int mt_ops_left; extern int mt_self[8192]; extern int mt_calls[8192]; extern int mt_child; extern int mt_total[8192]; }
#define HB_BUFFER_MAX_OPS_FACTOR mt_factor
#include "harfbuzz.cc"
extern "C" {
int mt_factor = 4096; int mt_ops_start, mt_ops_left, mt_child; int mt_self[8192], mt_calls[8192], mt_total[8192];
static hb_font_t *font; static unsigned out[262144];
#define EXPORT(name) __attribute__((export_name(#name)))
EXPORT(alloc) void *mt_alloc(unsigned n) { return malloc(n); }
EXPORT(set_font) void mt_set_font(char *data, unsigned n) {
  hb_blob_t *b = hb_blob_create(data, n, HB_MEMORY_MODE_READONLY, nullptr, nullptr);
  hb_face_t *f = hb_face_create(b, 0); font = hb_font_create(f);
}
EXPORT(shape) unsigned mt_shape(const char *text, unsigned n, int factor) {
  mt_factor = factor; mt_child = 0;
  memset(mt_self, 0, sizeof mt_self); memset(mt_calls, 0, sizeof mt_calls); memset(mt_total, 0, sizeof mt_total);
  hb_buffer_t *b = hb_buffer_create(); hb_buffer_add_utf8(b, text, n, 0, n); hb_buffer_guess_segment_properties(b);
  hb_shape(font, b, nullptr, 0);
  unsigned len; hb_glyph_info_t *info = hb_buffer_get_glyph_infos(b, &len);
  for (unsigned i = 0; i < len; i++) out[i] = info[i].codepoint;
  hb_buffer_destroy(b); return len;
}
EXPORT(glyphs) unsigned *mt_glyphs() { return out; }
EXPORT(used) int mt_used() { return mt_ops_start - mt_ops_left; }
EXPORT(self_costs) int *mt_self_costs() { return mt_self; }
EXPORT(total_costs) int *mt_total_costs() { return mt_total; }
EXPORT(call_counts) int *mt_call_counts() { return mt_calls; }
}
