"""Encrypted recording storage.

* Each recording has its own random 256-bit data key, stored only wrapped (AES-GCM) by the
  server's master key (`CANDOR_RECORDING_KEY`).
* While recording, the browser uploads MediaRecorder chunks; each is encrypted on arrival.
* On finish, chunks are decrypted into a private temporary directory, remuxed with ffmpeg
  (stream copy, no re-encode) so the WebM has duration and seek cues, then re-encrypted in
  1 MiB blocks. Block-wise AES-GCM lets the player seek: a byte range decrypts only the
  blocks it touches. The plaintext temporary files are deleted immediately after.
"""

from __future__ import annotations

import base64
import logging
import os
import re
import shutil
import struct
import subprocess
import tempfile
import uuid
from dataclasses import dataclass
from pathlib import Path

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from app.core.config import get_settings

log = logging.getLogger("candor.recordings")

MAGIC = b"CNDREC1\0"
BLOCK = 1 << 20
HEADER = struct.Struct("<8sIQ")  # magic, block size, plaintext size
NONCE = 12
TAG = 16
MAX_CHUNK_BYTES = 8 << 20


def _master_key() -> bytes:
    s = get_settings()
    if s.recording_key is not None:
        key = base64.b64decode(s.recording_key.get_secret_value())
        if len(key) != 32:
            raise RuntimeError("CANDOR_RECORDING_KEY must be base64 of 32 bytes")
        return key
    # Development only (production requires an explicit key): derive a separate key.
    return HKDF(
        algorithm=hashes.SHA256(), length=32, salt=None, info=b"candor-recordings-v1"
    ).derive(s.secret_key.get_secret_value().encode())


def new_wrapped_key(recording_id: uuid.UUID) -> str:
    data_key = AESGCM.generate_key(bit_length=256)
    nonce = os.urandom(NONCE)
    wrapped = AESGCM(_master_key()).encrypt(nonce, data_key, recording_id.bytes)
    return base64.b64encode(nonce + wrapped).decode()


def _unwrap(recording_id: uuid.UUID, wrapped_key: str) -> bytes:
    raw = base64.b64decode(wrapped_key)
    return AESGCM(_master_key()).decrypt(raw[:NONCE], raw[NONCE:], recording_id.bytes)


def _root() -> Path:
    return Path(get_settings().media_dir) / "recordings"


def recording_dir(session_id: uuid.UUID, recording_id: uuid.UUID) -> Path:
    return _root() / str(session_id) / str(recording_id)


def _chunk_path(d: Path, seq: int) -> Path:
    return d / f"chunk-{seq:06d}.enc"


@dataclass
class RecordingRef:
    id: uuid.UUID
    session_id: uuid.UUID
    wrapped_key: str


def store_chunk(ref: RecordingRef, seq: int, data: bytes) -> int:
    if not data or len(data) > MAX_CHUNK_BYTES:
        raise ValueError("chunk size out of range")
    d = recording_dir(ref.session_id, ref.id)
    d.mkdir(parents=True, exist_ok=True, mode=0o700)
    key = _unwrap(ref.id, ref.wrapped_key)
    nonce = os.urandom(NONCE)
    aad = f"{ref.id}:{seq}".encode()
    path = _chunk_path(d, seq)
    tmp = path.with_suffix(".part")
    tmp.write_bytes(nonce + AESGCM(key).encrypt(nonce, data, aad))
    tmp.replace(path)  # atomic: a retried upload of the same seq overwrites cleanly
    return len(data)


def _decrypt_chunks(ref: RecordingRef, out: Path) -> int:
    d = recording_dir(ref.session_id, ref.id)
    key = AESGCM(_unwrap(ref.id, ref.wrapped_key))
    chunks = sorted(d.glob("chunk-*.enc"))
    total = 0
    with out.open("wb") as f:
        for path in chunks:
            seq = int(path.stem.split("-")[1])
            raw = path.read_bytes()
            plain = key.decrypt(raw[:NONCE], raw[NONCE:], f"{ref.id}:{seq}".encode())
            f.write(plain)
            total += len(plain)
    return total


def _remux(src: Path, dst: Path) -> bool:
    ffmpeg = shutil.which(get_settings().ffmpeg_path)
    if ffmpeg is None:
        log.warning("ffmpeg not found; recording kept without seek index")
        return False
    proc = subprocess.run(  # noqa: S603 (fixed argv, no shell)
        [
            ffmpeg,
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-fflags",
            "+genpts",
            "-i",
            str(src),
            "-c",
            "copy",
            "-f",
            "webm",
            str(dst),
        ],
        capture_output=True,
        timeout=600,
        check=False,
    )
    if proc.returncode != 0:
        log.warning("ffmpeg remux failed: %s", proc.stderr.decode(errors="replace")[-400:])
        return False
    return True


def _duration_ms(path: Path) -> int | None:
    try:
        import av

        with av.open(str(path)) as container:
            if container.duration is None:
                return None
            return int(container.duration / 1000)  # microseconds -> ms
    except Exception:  # noqa: BLE001 (best effort)
        return None


def _encrypt_blocks(ref: RecordingRef, src: Path, dst: Path) -> int:
    key = AESGCM(_unwrap(ref.id, ref.wrapped_key))
    size = src.stat().st_size
    with src.open("rb") as fin, dst.open("wb") as fout:
        fout.write(HEADER.pack(MAGIC, BLOCK, size))
        index = 0
        while block := fin.read(BLOCK):
            nonce = os.urandom(NONCE)
            aad = ref.id.bytes + struct.pack("<Q", index)
            fout.write(nonce + key.encrypt(nonce, block, aad))
            index += 1
    return size


@dataclass
class Finalised:
    storage_key: str
    size_bytes: int
    duration_ms: int | None
    seekable: bool


def finalise(ref: RecordingRef) -> Finalised:
    d = recording_dir(ref.session_id, ref.id)
    final = d / "recording.enc"
    with tempfile.TemporaryDirectory(prefix="candor-rec-") as tmp:
        os.chmod(tmp, 0o700)
        raw = Path(tmp) / "raw.webm"
        fixed = Path(tmp) / "fixed.webm"
        if _decrypt_chunks(ref, raw) == 0:
            raise ValueError("recording has no data")
        seekable = _remux(raw, fixed)
        source = fixed if seekable else raw
        duration = _duration_ms(source)
        size = _encrypt_blocks(ref, source, final)
    for chunk in d.glob("chunk-*.enc"):
        chunk.unlink()
    return Finalised(
        storage_key=str(final.relative_to(_root())),
        size_bytes=size,
        duration_ms=duration,
        seekable=seekable,
    )


def read_range(ref: RecordingRef, storage_key: str, start: int, end: int) -> bytes:
    """Plaintext bytes [start, end] (inclusive), decrypting only the blocks needed."""
    path = _root() / storage_key
    key = AESGCM(_unwrap(ref.id, ref.wrapped_key))
    with path.open("rb") as f:
        magic, block, size = HEADER.unpack(f.read(HEADER.size))
        if magic != MAGIC:
            raise ValueError("not a Candor recording")
        end = min(end, size - 1)
        if start > end:
            return b""
        out = bytearray()
        stride = NONCE + block + TAG
        for index in range(start // block, end // block + 1):
            f.seek(HEADER.size + index * stride)
            raw = f.read(stride)
            plain = key.decrypt(raw[:NONCE], raw[NONCE:], ref.id.bytes + struct.pack("<Q", index))
            out += plain
        offset = start - (start // block) * block
        return bytes(out[offset : offset + (end - start + 1)])


_RANGE = re.compile(r"^bytes=(\d*)-(\d*)$")
MAX_RANGE = 4 << 20


@dataclass
class Slice:
    start: int
    end: int
    size: int
    partial: bool


def parse_range(header: str | None, size: int) -> Slice | None:
    """The bytes a Range header asks for (at most `MAX_RANGE`), or None if it is invalid."""
    if not header:
        end = min(size, MAX_RANGE) - 1
        return Slice(0, end, size, end + 1 < size)
    m = _RANGE.match(header.strip())
    if m is None or (not m.group(1) and not m.group(2)):
        return None
    if m.group(1):
        start = int(m.group(1))
        end = int(m.group(2)) if m.group(2) else size - 1
    else:  # suffix range: last N bytes
        start, end = max(0, size - int(m.group(2))), size - 1
    end = min(end, size - 1, start + MAX_RANGE - 1)
    if start >= size or end < start:
        return None
    return Slice(start, end, size, True)


def plaintext_size(storage_key: str) -> int:
    with (_root() / storage_key).open("rb") as f:
        _magic, _block, size = HEADER.unpack(f.read(HEADER.size))
        return int(size)


def delete_files(session_id: uuid.UUID, recording_id: uuid.UUID) -> None:
    shutil.rmtree(recording_dir(session_id, recording_id), ignore_errors=True)


def ffmpeg_available() -> bool:
    return shutil.which(get_settings().ffmpeg_path) is not None
