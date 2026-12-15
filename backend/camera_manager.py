"""Start/stop the dual-camera capture process from the web dashboard.

The capture itself runs in a separate Python process (scripts/camera_capture.py)
so camera access, YOLO inference and disk logging never block the API event loop.
The browser talks to this manager through /api/camera/start, /api/camera/stop and
/api/camera/status; the existing /api/camera/log and /api/camera/images endpoints
then stream the captured JSONL records and JPG snapshots to the dashboard.
"""
import os
import re
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Optional

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "scripts" / "camera_capture.py"
LOG_PATH = ROOT / "snapshots" / "ivcam_live.jsonl"
FALLBACK_LOG = ROOT / "snapshots" / "camera_log.jsonl"
SNAP_DIR = ROOT / "snapshots" / "images"
RUNNER_LOG = ROOT / "snapshots" / "camera_runner.log"
CAMERA_RE = re.compile(r"cameras:\s*\[([0-9,\s]*)\]")
CAMERA_NAME_RE = re.compile(r"camera index (\d+)\s+ok via \w+(?:\s+name=(.+))?$")


class CameraCaptureManager:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._proc: Optional[subprocess.Popen] = None
        self._thread: Optional[threading.Thread] = None
        self._started_at = 0.0
        self._cameras: list[int] = []
        self._names: dict[str, str] = {}
        self._error = ""
        self._last_line = ""
        self._stopping = False

    def running(self) -> bool:
        with self._lock:
            return self._proc is not None and self._proc.poll() is None

    def _status_unlocked(self) -> dict:
        proc = self._proc
        running = proc is not None and proc.poll() is None
        log_age = None
        log_size = 0
        if LOG_PATH.exists():
            stat = LOG_PATH.stat()
            log_age = round(time.time() - stat.st_mtime, 1)
            log_size = stat.st_size
        return {
            "running": running,
            "pid": proc.pid if proc is not None else None,
            "started_at": self._started_at or None,
            "uptime_s": round(time.time() - self._started_at, 1) if self._started_at else 0,
            "cameras": list(self._cameras),
            "camera_names": dict(self._names),
            "log_path": str(LOG_PATH.relative_to(ROOT)),
            "log_size": log_size,
            "last_log_age_s": log_age,
            "last_line": self._last_line[-300:],
            "error": self._error,
        }

    def status(self) -> dict:
        with self._lock:
            return self._status_unlocked()

    def _watch(self, proc: subprocess.Popen) -> None:
        try:
            RUNNER_LOG.parent.mkdir(parents=True, exist_ok=True)
            with RUNNER_LOG.open("a", encoding="utf-8") as logf:
                if proc.stdout is not None:
                    for line in proc.stdout:
                        text = line.rstrip()
                        logf.write(text + "\n")
                        logf.flush()
                        with self._lock:
                            self._last_line = text
                            match = CAMERA_RE.search(text)
                            if match:
                                self._cameras = [int(x) for x in re.findall(r"\d+", match.group(1))]
                            name_match = CAMERA_NAME_RE.search(text)
                            if name_match:
                                self._names[name_match.group(1)] = (name_match.group(2) or "").strip()
                            if "No cameras found" in text or "Failed to open camera" in text:
                                self._error = text
        finally:
            code = proc.wait()
            with self._lock:
                if code not in (0, None) and not self._stopping and not self._error:
                    self._error = f"capture process exited with code {code}"
                if self._stopping:
                    self._error = ""
                self._stopping = False

    def start(
        self,
        cameras: Optional[list[int]] = None,
        lanes: int = 2,
        model: str = "yolo26n.pt",
        conf: float = 0.35,
    ) -> dict:
        with self._lock:
            if self._proc is not None and self._proc.poll() is None:
                return self._status_unlocked()
            if not SCRIPT.exists():
                self._error = f"capture script not found: {SCRIPT}"
                return self._status_unlocked()

            LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
            try:
                LOG_PATH.write_text("", encoding="utf-8")
            except OSError as exc:
                self._error = f"cannot reset live log: {exc}"
                return self._status_unlocked()

            args = [
                sys.executable,
                "-u",
                str(SCRIPT),
                "--detect",
                "--ingest",
                "--duration",
                "0",
                "--snap-every",
                "2",
                "--lanes",
                str(max(1, int(lanes))),
                "--model",
                model,
                "--conf",
                str(conf),
                "--out",
                "snapshots/ivcam_live.jsonl",
                "--snap-dir",
                "snapshots/images",
            ]
            for cam in cameras or []:
                args.extend(["--cam", str(int(cam))])

            flags = subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0
            try:
                self._proc = subprocess.Popen(
                    args,
                    cwd=str(ROOT),
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True,
                    bufsize=1,
                    creationflags=flags,
                )
            except OSError as exc:
                self._error = f"failed to launch capture: {exc}"
                return self._status_unlocked()

            self._started_at = time.time()
            self._cameras = list(cameras or [])
            self._names = {}
            self._error = ""
            self._last_line = ""
            self._stopping = False
            self._thread = threading.Thread(target=self._watch, args=(self._proc,), daemon=True)
            self._thread.start()

        # Only wait briefly for an immediate crash (missing camera / bad model).
        # Camera discovery and YOLO warm-up take 10s+, so never block the HTTP
        # request that long: the dashboard polls /api/camera/status instead.
        deadline = time.monotonic() + 1.5
        while time.monotonic() < deadline:
            with self._lock:
                if self._proc is not None and self._proc.poll() is not None:
                    break
                if LOG_PATH.exists() and LOG_PATH.stat().st_size > 0:
                    break
            time.sleep(0.1)
        if self._thread is not None:
            self._thread.join(timeout=0.2)
        return self.status()

    def stop(self) -> dict:
        with self._lock:
            proc = self._proc
            if proc is None or proc.poll() is not None:
                return self._status_unlocked()
            self._stopping = True
            self._error = ""
        try:
            proc.terminate()
        except OSError:
            pass
        try:
            proc.wait(timeout=6)
        except subprocess.TimeoutExpired:
            try:
                proc.kill()
                proc.wait(timeout=3)
            except (OSError, subprocess.TimeoutExpired):
                pass
        return self.status()


CAMERA_CAPTURE = CameraCaptureManager()
