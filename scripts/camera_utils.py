"""Robust webcam opening helpers shared by the capture scripts.

iPhone via iVCam (and other virtual cameras) is fragile on Windows: opening
``cv2.VideoCapture(index, cv2.CAP_DSHOW)`` fails intermittently with

    VIDEOIO(DSHOW): backend is generally available but can't be used to capture by index

and the first frames can be empty while the phone stream warms up. The helpers
below try every Windows backend (DirectShow, Media Foundation), retry the open a
few times, and discard warm-up frames before declaring a camera usable.
"""
from __future__ import annotations

import re
import shutil
import subprocess
import time

import cv2

VIDEO_BACKENDS = (
    ("DSHOW", cv2.CAP_DSHOW),
    ("MSMF", cv2.CAP_MSMF),
)


def dshow_device_names() -> list[str]:
    """Best-effort list of DirectShow video device names, in index order.

    Uses ffmpeg if it is on PATH; the order matches DirectShow enumeration so
    ``names[index]`` is the device that ``cv2.VideoCapture(index, CAP_DSHOW)``
    opens. Returns an empty list when ffmpeg is unavailable.
    """
    exe = shutil.which("ffmpeg")
    if not exe:
        return []
    try:
        proc = subprocess.run(
            [exe, "-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"],
            capture_output=True, text=True, timeout=8,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    names: list[str] = []
    for line in (proc.stderr or "").splitlines():
        match = re.search(r'"([^"]+)"\s*\(video\)', line)
        if match:
            names.append(match.group(1))
    return names


def open_camera(index: int, attempts: int = 4, warmup: int = 6) -> tuple[cv2.VideoCapture | None, str | None]:
    """Open camera ``index`` on the first backend that actually streams a frame.

    Tries DSHOW -> MSMF and repeats the whole cycle ``attempts`` times (with a
    short pause) so a virtual device like iVCam has time to appear/release.
    Returns ``(cap, backend)`` on success or ``(None, None)`` if no frame can be
    read. Pass ``attempts=1`` for fast discovery of which indices exist.
    """
    rounds = max(1, attempts)
    for attempt in range(rounds):
        for name, backend in VIDEO_BACKENDS:
            cap = cv2.VideoCapture(index, backend)
            if cap.isOpened():
                for _ in range(max(1, warmup)):
                    ok, frame = cap.read()
                    if ok and frame is not None:
                        return cap, name
                    time.sleep(0.05)
            cap.release()
        if attempt < rounds - 1:
            time.sleep(0.4)
    return None, None


def find_cameras(max_index: int = 8) -> list[int]:
    """Return indices of cameras that open and deliver a frame."""
    names = dshow_device_names()
    found: list[int] = []
    for i in range(max_index):
        cap, backend = open_camera(i, attempts=1, warmup=3)
        if cap is not None:
            label = f" name={names[i]}" if i < len(names) else ""
            print(f"camera index {i} ok via {backend}{label}")
            found.append(i)
            cap.release()
    return found

