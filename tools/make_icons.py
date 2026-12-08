#!/usr/bin/env python3
# 小智聊天记录导出 · Chrome 扩展（Manifest V3）
# 作者：bingohuang
# 仓库：https://github.com/bingohuang/xiaozhi-export-extension
# 协议：MIT，详见仓库根目录的 LICENSE
"""生成插件图标。只用标准库（zlib / struct），不依赖 Pillow。

用法：python3 tools/make_icons.py
"""
import os
import struct
import zlib

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(ROOT, 'icons')
SIZES = (16, 32, 48, 128)

BG = (47, 107, 255)
WHITE = (255, 255, 255)
SAMPLES = 4


def inside_round_rect(x, y, x0, y0, x1, y1, r):
    if x < x0 or x > x1 or y < y0 or y > y1:
        return False
    cx = min(max(x, x0 + r), x1 - r)
    cy = min(max(y, y0 + r), y1 - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r


def inside_triangle(px, py, a, b, c):
    def sign(p1, p2, p3):
        return (p1[0] - p3[0]) * (p2[1] - p3[1]) - (p2[0] - p3[0]) * (p1[1] - p3[1])

    d1 = sign((px, py), a, b)
    d2 = sign((px, py), b, c)
    d3 = sign((px, py), c, a)
    return not (((d1 < 0) or (d2 < 0) or (d3 < 0)) and ((d1 > 0) or (d2 > 0) or (d3 > 0)))


def color_at(x, y):
    """x、y 是 0..1 的归一化坐标，返回 (r, g, b, a)。"""
    if not inside_round_rect(x, y, 0.0, 0.0, 1.0, 1.0, 0.22):
        return (0, 0, 0, 0)
    if inside_triangle(x, y, (0.30, 0.60), (0.48, 0.60), (0.30, 0.80)):
        return WHITE + (255,)
    if inside_round_rect(x, y, 0.20, 0.24, 0.80, 0.66, 0.10):
        for cx in (0.35, 0.50, 0.65):
            if (x - cx) ** 2 + (y - 0.45) ** 2 <= 0.05 ** 2:
                return BG + (255,)
        return WHITE + (255,)
    return BG + (255,)


def render(size):
    rows = []
    per_pixel = SAMPLES * SAMPLES
    for py in range(size):
        row = bytearray()
        for px in range(size):
            r = g = b = a = 0
            for sy in range(SAMPLES):
                for sx in range(SAMPLES):
                    x = (px + (sx + 0.5) / SAMPLES) / size
                    y = (py + (sy + 0.5) / SAMPLES) / size
                    cr, cg, cb, ca = color_at(x, y)
                    r += cr * ca
                    g += cg * ca
                    b += cb * ca
                    a += ca
            if a == 0:
                row += bytes((0, 0, 0, 0))
            else:
                row += bytes((round(r / a), round(g / a), round(b / a), round(a / per_pixel)))
        rows.append(bytes(row))
    return rows


def png_chunk(tag, data):
    body = tag + data
    return struct.pack('>I', len(data)) + body + struct.pack('>I', zlib.crc32(body) & 0xFFFFFFFF)


def write_png(path, size, rows):
    raw = b''.join(b'\x00' + row for row in rows)
    data = b'\x89PNG\r\n\x1a\n'
    data += png_chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0))
    data += png_chunk(b'IDAT', zlib.compress(raw, 9))
    data += png_chunk(b'IEND', b'')
    with open(path, 'wb') as handle:
        handle.write(data)


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    for size in SIZES:
        path = os.path.join(OUT_DIR, 'icon%d.png' % size)
        write_png(path, size, render(size))
        print('wrote %s (%dx%d)' % (path, size, size))


if __name__ == '__main__':
    main()
