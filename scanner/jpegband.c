/* Decode only rows [r0, r1) of a JPEG to BGR. Rows above are skipped
 * (entropy-decoded only), rows below are never read.
 * Used through jpegband.py, which falls back to OpenCV when this is not built.
 * Build: python3 jpegband.py build   (needs gcc and the libjpeg headers:
 * sudo apt install libjpeg62-turbo-dev) */
#include <stdio.h>
#include <setjmp.h>
#include <jpeglib.h>

struct err { struct jpeg_error_mgr pub; jmp_buf jb; };
static void on_error(j_common_ptr c) { longjmp(((struct err *)c->err)->jb, 1); }
static void on_message(j_common_ptr c, int level) { (void)c; (void)level; }

/* -> 0 and *w, *h (full image size) on success; -1 on a damaged file.
 * out must hold (r1 - r0) * stride bytes; stride >= 3 * width. */
int jpegband_size(const unsigned char *buf, unsigned long len, int *w, int *h)
{
    struct jpeg_decompress_struct c; struct err e;
    c.err = jpeg_std_error(&e.pub); e.pub.error_exit = on_error; e.pub.emit_message = on_message;
    if (setjmp(e.jb)) { jpeg_destroy_decompress(&c); return -1; }
    jpeg_create_decompress(&c);
    jpeg_mem_src(&c, (unsigned char *)buf, len);
    jpeg_read_header(&c, TRUE);
    *w = c.image_width; *h = c.image_height;
    jpeg_destroy_decompress(&c);
    return 0;
}

int jpegband_decode(const unsigned char *buf, unsigned long len, int r0, int r1,
                    unsigned char *out, long stride)
{
    struct jpeg_decompress_struct c; struct err e;
    c.err = jpeg_std_error(&e.pub); e.pub.error_exit = on_error; e.pub.emit_message = on_message;
    if (setjmp(e.jb)) { jpeg_destroy_decompress(&c); return -1; }
    jpeg_create_decompress(&c);
    jpeg_mem_src(&c, (unsigned char *)buf, len);
    jpeg_read_header(&c, TRUE);
    c.out_color_space = JCS_EXT_BGR;
    jpeg_start_decompress(&c);
    if (r0 < 0 || r1 > (int)c.output_height || r0 >= r1 || stride < 3L * c.output_width) {
        jpeg_destroy_decompress(&c); return -2;
    }
    if (r0 > 0) jpeg_skip_scanlines(&c, r0);
    while ((int)c.output_scanline < r1) {
        JSAMPROW row = out + (long)(c.output_scanline - r0) * stride;
        jpeg_read_scanlines(&c, &row, 1);
    }
    jpeg_abort_decompress(&c);
    jpeg_destroy_decompress(&c);
    return 0;
}
