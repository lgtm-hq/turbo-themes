#!/usr/bin/env python3
"""Build hostile zip fixtures for test/renovate-theme-sync.test.ts.

The spec (JSON, argv[2]) lists entries and optional byte-level patches that
a well-behaved archiver would never produce: NUL bytes in names, forged
local or central-directory sizes, the encryption flag, and corrupt
compressed streams.

Usage:
    build_zip.py <out.zip> '<json spec>'

Spec::

    {
      "entries": [{"name": str, "data": str, "repeat": int, "mode": int,
                   "deflate": bool, "raw": str (latin-1 bytes)}],
      "nul_marker": str,       # replaced by NUL in names after writing
      "patches": [{"index": int, "central_size": int, "local_size": int,
                   "encrypt": bool, "corrupt_stream": bool}]
    }
"""

from __future__ import annotations

import io
import json
import struct
import sys
import zipfile
from typing import Any

CENTRAL_SIGNATURE = b"PK\x01\x02"
LOCAL_HEADER_SIZE = 30
CENTRAL_HEADER_SIZE = 46


def write_entries(entries: list[dict[str, Any]]) -> bytearray:
    """Write the entries with zipfile and return the archive bytes.

    Args:
        entries: Entry specs.

    Returns:
        Archive bytes.
    """
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for entry in entries:
            info = zipfile.ZipInfo(entry["name"])
            info.create_system = 3
            info.external_attr = entry.get("mode", 0o100644) << 16
            if entry.get("deflate", False):
                info.compress_type = zipfile.ZIP_DEFLATED
            if "raw" in entry:
                data = entry["raw"].encode("latin-1")
            else:
                data = entry.get("data", "").encode() * entry.get("repeat", 1)
            archive.writestr(info, data)
    return bytearray(buffer.getvalue())


def central_offsets(raw: bytearray) -> list[int]:
    """Return the offset of each central-directory record, in order.

    Args:
        raw: Archive bytes.

    Returns:
        Offsets of the central-directory records.
    """
    offsets = []
    position = raw.find(CENTRAL_SIGNATURE)
    while position != -1 and raw[position : position + 4] == CENTRAL_SIGNATURE:
        offsets.append(position)
        name_len, extra_len, comment_len = struct.unpack(
            "<HHH",
            raw[position + 28 : position + 34],
        )
        position += CENTRAL_HEADER_SIZE + name_len + extra_len + comment_len
    return offsets


def apply_patch(raw: bytearray, central: int, patch: dict[str, Any]) -> None:
    """Apply one byte-level patch to an entry, in place.

    Args:
        raw: Archive bytes.
        central: Offset of the entry's central-directory record.
        patch: Patch spec.
    """
    local = struct.unpack("<I", raw[central + 42 : central + 46])[0]
    if "central_size" in patch:
        raw[central + 24 : central + 28] = struct.pack("<I", patch["central_size"])
    if "local_size" in patch:
        raw[local + 22 : local + 26] = struct.pack("<I", patch["local_size"])
    if patch.get("encrypt", False):
        for flags_at in (central + 8, local + 6):
            flags = struct.unpack("<H", raw[flags_at : flags_at + 2])[0]
            raw[flags_at : flags_at + 2] = struct.pack("<H", flags | 0x1)
    if patch.get("corrupt_stream", False):
        name_len, extra_len = struct.unpack("<HH", raw[local + 26 : local + 30])
        start = local + LOCAL_HEADER_SIZE + name_len + extra_len
        raw[start : start + 8] = b"\xff" * 8


def main(argv: list[str]) -> int:
    """Build the fixture described by the JSON spec.

    Args:
        argv: ``[out_path, json_spec]``.

    Returns:
        Process exit code.
    """
    out_path, spec_json = argv
    spec = json.loads(spec_json)
    raw = write_entries(spec["entries"])
    offsets = central_offsets(raw)
    for patch in spec.get("patches", []):
        apply_patch(raw, offsets[patch["index"]], patch)
    marker = spec.get("nul_marker")
    if marker:
        raw = bytearray(raw.replace(marker.encode(), b"\x00"))
    with open(out_path, "wb") as handle:
        handle.write(raw)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
