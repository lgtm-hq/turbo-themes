#!/usr/bin/env python3
"""Validate and extract the theme-sync artifact in the trusted publish job.

Used by .github/workflows/maintenance-renovate-theme-sync-publish.yml. The artifact
is produced by the untrusted ``generate`` job, which runs code from the pull
request head, so its contents are attacker-controlled data. The publish job
downloads it as a raw zip (``skip-decompress``) and this script is the only
thing that reads it. Nothing in the artifact is ever executed.

Every entry is checked before anything is written. The upload is refused if
any entry:

- is absolute, contains ``..``, ``.``, empty components or backslashes;
- has a ``.github`` component (refused outright);
- is a symlink or another non-regular file type;
- is larger than the per-file cap, or the entries together exceed the
  total cap (sizes are enforced on the bytes actually read, not only the
  sizes the zip header claims);
- is a duplicate, is not UTF-8 text, or contains NUL bytes;
- has a NUL in its stored name (zipfile would silently truncate it);
- cannot be decompressed cleanly (corrupt data, forged sizes, bad CRC);
- is not on the allowlist ``src/themes/packs/<name>.synced.ts``.

Only after every entry passes are the files written under ``--dest`` and
their repository paths listed, one per line, in ``--list-out``.

Usage:
    renovate_theme_sync_extract.py --zip-dir DIR --dest DIR --list-out FILE
"""

from __future__ import annotations

import argparse
import os
import re
import stat
import sys
import zipfile
import zlib
from dataclasses import dataclass
from pathlib import Path

ALLOWED_PATH = re.compile(r"src/themes/packs/[a-z0-9][a-z0-9-]*\.synced\.ts")
ALLOWED_DIRS = frozenset({"src/", "src/themes/", "src/themes/packs/"})
DEFAULT_MAX_FILE_BYTES = 256 * 1024
DEFAULT_MAX_TOTAL_BYTES = 2 * 1024 * 1024
DEFAULT_MAX_ENTRIES = 32
DEFAULT_MAX_ZIP_BYTES = 4 * 1024 * 1024
UNIX_CREATE_SYSTEM = 3


class ArtifactRejectedError(Exception):
    """Raised when the artifact fails validation."""


@dataclass(frozen=True)
class Limits:
    """Size and count caps applied to the artifact."""

    max_file_bytes: int
    max_total_bytes: int
    max_entries: int
    max_zip_bytes: int


def find_zip(zip_dir: Path, limits: Limits) -> Path:
    """Return the single regular zip file in ``zip_dir``.

    Args:
        zip_dir: Directory the raw artifact was downloaded into.
        limits: Size caps.

    Returns:
        Path to the zip file.

    Raises:
        ArtifactRejectedError: If the directory does not hold exactly one
            regular file within the size cap.
    """
    entries = list(zip_dir.iterdir())
    if len(entries) != 1:
        raise ArtifactRejectedError(
            f"expected exactly one downloaded file in {zip_dir}, found {len(entries)}",
        )
    candidate = entries[0]
    info = candidate.lstat()
    if not stat.S_ISREG(info.st_mode):
        raise ArtifactRejectedError(
            f"downloaded artifact is not a regular file: {candidate.name}",
        )
    if info.st_size > limits.max_zip_bytes:
        raise ArtifactRejectedError(
            f"downloaded artifact is {info.st_size} bytes, over the "
            f"{limits.max_zip_bytes}-byte cap",
        )
    return candidate


def check_name(name: str) -> None:
    """Reject entry names that are unsafe regardless of the allowlist.

    Args:
        name: Entry name as stored in the zip.

    Raises:
        ArtifactRejectedError: If the name is unsafe.
    """
    if not name or "\x00" in name or "\\" in name:
        raise ArtifactRejectedError(f"malformed entry name: {name!r}")
    if name.startswith("/") or re.match(r"[A-Za-z]:", name):
        raise ArtifactRejectedError(f"absolute path: {name}")
    parts = name.rstrip("/").split("/")
    if ".." in parts:
        raise ArtifactRejectedError(f"path contains '..': {name}")
    if any(part in {"", "."} for part in parts):
        raise ArtifactRejectedError(f"path contains empty or '.' components: {name}")
    if ".github" in parts:
        raise ArtifactRejectedError(f".github paths are refused outright: {name}")


def check_type(info: zipfile.ZipInfo) -> None:
    """Reject symlinks and other non-regular file entries.

    Args:
        info: Zip entry metadata.

    Raises:
        ArtifactRejectedError: If the entry is not a regular file or an
            allowed directory.
    """
    mode = info.external_attr >> 16
    if info.create_system == UNIX_CREATE_SYSTEM and stat.S_IFMT(mode):
        if stat.S_ISLNK(mode):
            raise ArtifactRejectedError(f"symlink: {info.filename}")
        if info.is_dir():
            if not stat.S_ISDIR(mode):
                raise ArtifactRejectedError(f"non-regular file: {info.filename}")
        elif not stat.S_ISREG(mode):
            raise ArtifactRejectedError(f"non-regular file: {info.filename}")
    if info.flag_bits & 0x1:
        raise ArtifactRejectedError(f"encrypted entry: {info.filename}")


def read_entry(archive: zipfile.ZipFile, info: zipfile.ZipInfo, cap: int) -> bytes:
    """Read one entry, enforcing ``cap`` on the decompressed bytes.

    Args:
        archive: Open zip archive.
        info: Entry to read.
        cap: Maximum allowed size in bytes.

    Returns:
        Entry contents.

    Raises:
        ArtifactRejectedError: If the entry exceeds the cap or is not text.
    """
    if info.file_size > cap:
        raise ArtifactRejectedError(
            f"oversized entry: {info.filename} is {info.file_size} bytes "
            f"(cap {cap})",
        )
    with archive.open(info) as handle:
        data = handle.read(cap + 1)
    if len(data) > cap:
        raise ArtifactRejectedError(
            f"oversized entry: {info.filename} exceeds {cap} bytes",
        )
    if len(data) != info.file_size:
        raise ArtifactRejectedError(
            f"corrupt or unsupported zip: {info.filename} declares "
            f"{info.file_size} bytes but holds {len(data)}",
        )
    if b"\x00" in data:
        raise ArtifactRejectedError(f"entry contains NUL bytes: {info.filename}")
    try:
        data.decode("utf-8")
    except UnicodeDecodeError as error:
        raise ArtifactRejectedError(
            f"entry is not UTF-8 text: {info.filename}",
        ) from error
    return data


def check_entries(
    archive: zipfile.ZipFile,
    limits: Limits,
) -> dict[str, bytes]:
    """Check every entry of an open archive.

    Args:
        archive: Open artifact zip.
        limits: Size and count caps.

    Returns:
        Mapping of repository path to file contents.

    Raises:
        ArtifactRejectedError: If any entry fails validation.
    """
    accepted: dict[str, bytes] = {}
    infos = archive.infolist()
    if len(infos) > limits.max_entries:
        raise ArtifactRejectedError(
            f"{len(infos)} entries, over the {limits.max_entries}-entry cap",
        )
    total = 0
    for info in infos:
        # zipfile truncates names at the first NUL; orig_filename keeps the
        # name as stored, so a NUL-smuggled name is rejected, not shortened.
        if info.orig_filename != info.filename:
            raise ArtifactRejectedError(
                f"malformed entry name: {info.orig_filename!r}",
            )
        name = info.filename
        check_name(name)
        check_type(info)
        if info.is_dir():
            if name not in ALLOWED_DIRS:
                raise ArtifactRejectedError(f"path outside allowlist: {name}")
            continue
        data = read_entry(archive, info, limits.max_file_bytes)
        total += len(data)
        if total > limits.max_total_bytes:
            raise ArtifactRejectedError(
                f"artifact exceeds the {limits.max_total_bytes}-byte total cap",
            )
        if not ALLOWED_PATH.fullmatch(name):
            raise ArtifactRejectedError(f"path outside allowlist: {name}")
        if name in accepted:
            raise ArtifactRejectedError(f"duplicate entry: {name}")
        accepted[name] = data
    return accepted


def validate(zip_path: Path, limits: Limits) -> dict[str, bytes]:
    """Validate every entry of the artifact zip.

    Corrupt archives (bad structure, CRC mismatch, a size header that does
    not match the stream, broken deflate data, truncation, unsupported
    compression) are reported as rejections, never as a traceback.

    Args:
        zip_path: Path to the raw artifact zip.
        limits: Size and count caps.

    Returns:
        Mapping of repository path to file contents.

    Raises:
        ArtifactRejectedError: If any entry fails validation.
    """
    try:
        with zipfile.ZipFile(zip_path) as archive:
            accepted = check_entries(archive, limits)
    except (
        zipfile.BadZipFile,
        zipfile.LargeZipFile,
        zlib.error,
        EOFError,
        NotImplementedError,
    ) as error:
        raise ArtifactRejectedError(
            f"corrupt or unsupported zip: {type(error).__name__}: {error}",
        ) from error
    if not accepted:
        raise ArtifactRejectedError("artifact contains no synced theme files")
    return accepted


def write_files(dest: Path, files: dict[str, bytes]) -> None:
    """Write validated files under ``dest`` without following symlinks.

    Args:
        dest: Destination root (the publish job's workspace).
        files: Mapping of repository path to contents.

    Raises:
        ArtifactRejectedError: If a destination path already exists or a
            parent directory is a symlink.
    """
    root = dest.resolve(strict=True)
    for rel_path, data in sorted(files.items()):
        target = root / rel_path
        parent = target.parent
        current = root
        for part in parent.relative_to(root).parts:
            current = current / part
            if current.is_symlink():
                raise ArtifactRejectedError(
                    f"destination parent is a symlink: {current}"
                )
            current.mkdir(exist_ok=True)
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
        try:
            descriptor = os.open(target, flags, 0o644)
        except FileExistsError as error:
            raise ArtifactRejectedError(
                f"destination already exists: {rel_path}",
            ) from error
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(data)


def parse_args(argv: list[str]) -> argparse.Namespace:
    """Parse command-line arguments.

    Args:
        argv: Arguments without the program name.

    Returns:
        Parsed arguments.
    """
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--zip-dir", type=Path, required=True)
    parser.add_argument("--dest", type=Path, required=True)
    parser.add_argument("--list-out", type=Path, required=True)
    parser.add_argument("--max-file-bytes", type=int, default=DEFAULT_MAX_FILE_BYTES)
    parser.add_argument("--max-total-bytes", type=int, default=DEFAULT_MAX_TOTAL_BYTES)
    parser.add_argument("--max-entries", type=int, default=DEFAULT_MAX_ENTRIES)
    parser.add_argument("--max-zip-bytes", type=int, default=DEFAULT_MAX_ZIP_BYTES)
    return parser.parse_args(argv)


def main(argv: list[str]) -> int:
    """Validate the artifact and extract the allowed files.

    Args:
        argv: Arguments without the program name.

    Returns:
        Process exit code.
    """
    args = parse_args(argv)
    limits = Limits(
        max_file_bytes=args.max_file_bytes,
        max_total_bytes=args.max_total_bytes,
        max_entries=args.max_entries,
        max_zip_bytes=args.max_zip_bytes,
    )
    try:
        files = validate(find_zip(args.zip_dir, limits), limits)
        write_files(args.dest, files)
    except ArtifactRejectedError as error:
        print(f"::error::Theme sync artifact rejected: {error}", file=sys.stderr)
        return 1
    args.list_out.write_text(
        "".join(f"{path}\n" for path in sorted(files)),
        encoding="utf-8",
    )
    print(f"Accepted {len(files)} synced theme file(s)")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
