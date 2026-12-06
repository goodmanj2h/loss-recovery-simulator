#!/usr/bin/env python3
"""
여러 해상도의 PNG 파일을 Windows 정식 .ico 아이콘 파일로 묶어주는 스크립트입니다.
외부 패키지 설치 없이 Python 표준 라이브러리(struct)만 사용합니다.

사용법: python3 make_ico.py <출력.ico> <16.png> <32.png> <48.png> <64.png> <128.png> <256.png>
"""

import os
import struct
import sys


def read_png_dimensions(png_bytes: bytes) -> tuple[int, int]:
    """PNG 헤더(IHDR)에서 가로·세로 픽셀 크기를 읽습니다."""
    if png_bytes[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("유효한 PNG 파일이 아닙니다.")
    width, height = struct.unpack(">II", png_bytes[16:24])
    return width, height


def build_ico(output_path: str, png_paths: list[str]) -> None:
    """PNG 데이터를 Windows ICO (PNG-in-ICO) 규격 바이너리로 조립합니다."""
    entries = []
    for path in png_paths:
        with open(path, "rb") as f:
            data = f.read()
        width, height = read_png_dimensions(data)
        entries.append((width, height, data))

    count = len(entries)
    # ICONDIR 헤더 (6바이트): reserved=0, type=1(ICO), count=이미지 개수
    header = struct.pack("<HHH", 0, 1, count)

    # 각 ICONDIRENTRY는 16바이트이므로 데이터 시작 오프셋은 6 + 16 * count
    offset = 6 + 16 * count
    directory = bytearray()
    payload = bytearray()

    for width, height, data in entries:
        # ICO 규격에서 256px은 0으로 표기합니다.
        w_byte = 0 if width >= 256 else width
        h_byte = 0 if height >= 256 else height
        entry = struct.pack(
            "<BBBBHHII",
            w_byte,       # 너비
            h_byte,       # 높이
            0,            # 팔레트 색상 수 (트루컬러는 0)
            0,            # 예약 바이트
            1,            # 컬러 플레인
            32,           # 픽셀당 비트 수 (RGBA 32비트)
            len(data),    # 이미지 데이터 바이트 길이
            offset,       # 파일 내 데이터 시작 위치
        )
        directory.extend(entry)
        payload.extend(data)
        offset += len(data)

    os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
    with open(output_path, "wb") as out:
        out.write(header)
        out.write(directory)
        out.write(payload)


if __name__ == "__main__":
    if len(sys.argv) < 3:
        print("사용법: python3 make_ico.py <출력.ico> <PNG 파일들...>", file=sys.stderr)
        sys.exit(1)
    build_ico(sys.argv[1], sys.argv[2:])
    print(f"✅ Windows ICO 생성 완료: {sys.argv[1]}")
