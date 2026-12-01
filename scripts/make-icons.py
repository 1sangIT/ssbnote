"""외부 라이브러리 없이 앱 아이콘(PNG)을 생성한다."""
import struct, zlib, pathlib

def png(size):
    rows = bytearray()
    for y in range(size):
        rows.append(0)
        v = y / size
        for x in range(size):
            u = x / size
            c = (31, 95, 191)
            if 0.27 <= u <= 0.73 and 0.2 <= v <= 0.8:
                c = (255, 255, 255)
                if u > 0.34 and u < 0.66 and any(abs(v - l) < 0.012 for l in (0.36, 0.48, 0.60)):
                    c = (31, 95, 191)
            rows += bytes(c)
    def chunk(t, d):
        return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d))
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(bytes(rows), 9)) + chunk(b'IEND', b'')

out = pathlib.Path(__file__).resolve().parent.parent / 'public'
for s in (192, 512):
    (out / f'icon-{s}.png').write_bytes(png(s))
# Windows 바로 가기용 ICO (PNG 내장)
data = png(256)
(out / 'icon.ico').write_bytes(struct.pack('<HHHBBBBHHII', 0, 1, 1, 0, 0, 0, 0, 1, 32, len(data), 22) + data)
