"""Real-time camera capture: threaded readers + YOLO26 tracking + traffic metrics -> JSONL log.

Per-detection fields (10-11): vehicle_id (ByteTrack), confidence
Derived per tick (12-19): vehicle_speed, direction, lane_id, count_in,
count_out, traffic_density, occupancy, congestion_level
Input (20): weather (--weather flag)

Usage:
    python scripts/camera_capture.py --detect --duration 30
    python scripts/camera_capture.py --detect --ingest --weather rain --lanes 3
    python scripts/camera_capture.py --cam 1 --detect --show
    python scripts/camera_capture.py --cam 0 --cam 1 --detect --show --snap-every 5
    python scripts/camera_capture.py --detect --px-per-meter 25   # speed calibration

Log: snapshots/camera_log.jsonl (one JSON record per second)
Snapshots: snapshots/images/ (JPG, press s in --show mode or use --snap-every)
"""
import argparse
import json
import math
import sys
import threading
import time
from collections import deque
from pathlib import Path

import cv2
import numpy as np

from camera_utils import find_cameras, open_camera

ROOT = Path(__file__).resolve().parent.parent
INGEST_URL = "http://127.0.0.1:8050/api/live/ingest"
DEVICE_KEY_PATH = ROOT / "backend" / ".device_key"

VEHICLE_CLASSES = {2, 3, 5, 7}
CLASS_NAMES = {2: "car", 3: "motorcycle", 5: "bus", 7: "truck"}

DET_INTERVAL = 0.50      # run tracker ~2 Hz per camera (fits CPU: 192 ms/call)
TRACK_TTL = 1.0          # seconds before an unseen track counts as count_out
HORIZON = 1.5            # seconds of history for direction
STILL_PX = 3.0           # displacement below this = stationary


def save_frame(snap_dir: Path, tag: str, frame: np.ndarray) -> Path:
    snap_dir.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d_%H%M%S") + f"_{int(time.time() * 1000) % 1000:03d}"
    path = snap_dir / f"{stamp}_{tag}.jpg"
    cv2.imwrite(str(path), frame)
    print(f"saved snapshot: {path}")
    return path


class CameraReader(threading.Thread):
    def __init__(self, index: int):
        super().__init__(daemon=True)
        self.index = index
        self.cap, self.backend = open_camera(index)
        self.ok = self.cap is not None
        self.frame: np.ndarray | None = None
        self.frames = 0
        self.read_fail = 0
        self._lock = threading.Lock()

    def run(self) -> None:
        while self.ok:
            ok, frame = self.cap.read()
            if not ok or frame is None:
                self.read_fail += 1
                time.sleep(0.01)
                continue
            with self._lock:
                self.frame = frame
                self.frames += 1

    def latest(self) -> np.ndarray | None:
        with self._lock:
            return None if self.frame is None else self.frame.copy()

    def stop(self) -> None:
        self.ok = False
        if self.cap is not None:
            self.cap.release()


class Track:
    __slots__ = ("cls", "conf", "xyxy", "speed_kmh", "last_t", "history")

    def __init__(self, cls: int, conf: float, xyxy, now: float):
        self.cls = cls
        self.conf = conf
        self.xyxy = xyxy
        self.speed_kmh = 0.0
        self.last_t = now
        self.history = deque(maxlen=32)  # (t, cx, cy)
        self.history.append((now, (xyxy[0] + xyxy[2]) / 2, (xyxy[1] + xyxy[3]) / 2))


class CameraDetector:
    """YOLO26 tracking + traffic metrics for one camera (own model = own tracker)."""

    def __init__(self, model_name: str, conf: float, lanes: int, px_per_meter: float,
                 stagger: float = 0.0):
        from ultralytics import YOLO

        path = ROOT / model_name
        self.model = YOLO(str(path) if path.exists() else model_name)
        self.conf = conf
        self.lanes = lanes
        self.px_per_meter = px_per_meter
        self.tracks: dict[int, Track] = {}
        self.count_in = 0
        self.count_out = 0
        self.last_det = time.monotonic() - DET_INTERVAL + stagger
        self.last_result: dict = {"detections": [], "traffic": {}}

    def _direction(self, tr: Track) -> str:
        hist = tr.history
        if len(hist) < 2:
            return "stationary"
        (t0, x0, y0), (t1, x1, y1) = hist[0], hist[-1]
        if t1 - t0 < 0.2:
            return "stationary"
        dx, dy = x1 - x0, y1 - y0
        if abs(dx) < STILL_PX and abs(dy) < STILL_PX:
            return "stationary"
        if abs(dx) >= abs(dy):
            return "east" if dx > 0 else "west"
        return "south" if dy > 0 else "north"  # image y grows downward

    @staticmethod
    def _congestion(density: float, avg_speed: float) -> str:
        if avg_speed and avg_speed < 10:
            return "jammed"
        if density >= 2.0:
            return "heavy"
        if density >= 1.0:
            return "moderate"
        if density >= 0.4:
            return "light"
        return "free"

    def process(self, frame: np.ndarray, now: float) -> tuple[np.ndarray, dict]:
        if now - self.last_det < DET_INTERVAL:
            return frame, self.last_result
        self.last_det = now

        h, w = frame.shape[:2]
        lane_w = w / self.lanes
        results = self.model.track(frame, conf=self.conf, persist=True,
                                   tracker="bytetrack.yaml", verbose=False)[0]

        seen: set[int] = set()
        detections: list[dict] = []

        if results.boxes is not None:
            for box in results.boxes:
                cls = int(box.cls[0])
                if cls not in VEHICLE_CLASSES:
                    continue
                conf = float(box.conf[0])
                x1, y1, x2, y2 = map(int, box.xyxy[0])
                cx, cy = (x1 + x2) / 2, (y1 + y2) / 2
                tid = int(box.id[0]) if box.id is not None else None
                label = CLASS_NAMES.get(cls, str(cls))
                lane = min(self.lanes, int(cx / lane_w) + 1)

                if tid is not None:
                    tr = self.tracks.get(tid)
                    if tr is None:
                        self.count_in += 1
                        self.tracks[tid] = Track(cls, conf, (x1, y1, x2, y2), now)
                    else:
                        dt = now - tr.last_t
                        if dt >= 0.1:
                            ox, oy = tr.history[-1][1], tr.history[-1][2]
                            dist_px = math.hypot(cx - ox, cy - oy)
                            inst = (dist_px / self.px_per_meter) / dt * 3.6  # km/h
                            tr.speed_kmh = 0.7 * tr.speed_kmh + 0.3 * inst
                            tr.last_t = now
                            tr.history.append((now, cx, cy))
                        tr.cls, tr.conf, tr.xyxy = cls, conf, (x1, y1, x2, y2)
                        seen.add(tid)
                    speed = round(self.tracks[tid].speed_kmh, 1)
                    direction = self._direction(self.tracks[tid]) if tid in seen else "stationary"
                else:
                    speed, direction = 0.0, "stationary"

                detections.append({
                    "vehicle_id": tid,          # 10
                    "class": label,
                    "confidence": round(conf, 3),  # 11
                    "vehicle_speed": speed,     # 12 km/h
                    "direction": direction,    # 13
                    "lane_id": lane,            # 14
                    "bbox": [x1, y1, x2, y2],
                })
                cv2.rectangle(frame, (x1, y1), (x2, y2), (0, 255, 0), 2)
                cv2.putText(frame, f"#{tid} {label} {speed:.0f}km/h L{lane}",
                            (x1, max(20, y1 - 6)),
                            cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 255, 0), 2)

        # count_out: tracks unseen beyond TTL
        gone = [tid for tid, tr in self.tracks.items()
                if tid not in seen and now - tr.last_t > TRACK_TTL]
        for tid in gone:
            del self.tracks[tid]
            self.count_out += 1

        active = len(self.tracks)
        occupancy = sum(max(0, d["bbox"][2] - d["bbox"][0]) *
                        max(0, d["bbox"][3] - d["bbox"][1]) for d in detections) / (w * h) * 100
        density = round(active / self.lanes, 2) if self.lanes else 0.0
        speeds = [tr.speed_kmh for tr in self.tracks.values() if tr.speed_kmh > 0]
        avg_speed = round(sum(speeds) / len(speeds), 1) if speeds else 0.0

        traffic = {
            "count_in": self.count_in,             # 15
            "count_out": self.count_out,           # 16
            "active": active,
            "traffic_density": density,             # 17 vehicles/lane
            "occupancy": round(occupancy, 2),       # 18 % of frame
            "congestion_level": self._congestion(density, avg_speed),  # 19
            "avg_speed_kmh": avg_speed,
        }
        self.last_result = {"detections": detections, "traffic": traffic}
        return frame, self.last_result


def ingest(total: int, present: bool) -> None:
    import urllib.request

    key = DEVICE_KEY_PATH.read_text(encoding="utf-8").strip()
    body = json.dumps({
        "device_id": "cam-capture",
        "ir_total": total,
        "ultrasonic": 1 if present else 0,
        "temp_c": 24.5,
    }).encode()
    req = urllib.request.Request(INGEST_URL, data=body, method="POST",
                                 headers={"Content-Type": "application/json",
                                          "X-Device-Key": key})
    with urllib.request.urlopen(req, timeout=2) as r:
        r.read()


def main() -> int:
    p = argparse.ArgumentParser(description="Real-time camera capture -> JSONL log")
    p.add_argument("--cam", type=int, action="append", default=None)
    p.add_argument("--detect", action="store_true", help="YOLO26 tracking + metrics")
    p.add_argument("--ingest", action="store_true", help="POST counts to backend")
    p.add_argument("--model", default="yolo26n.pt")
    p.add_argument("--conf", type=float, default=0.35)
    p.add_argument("--duration", type=float, default=30.0)
    p.add_argument("--out", default="snapshots/camera_log.jsonl")
    p.add_argument("--show", action="store_true")
    p.add_argument("--snap-dir", default="snapshots/images",
                   help="folder for saved JPG snapshots")
    p.add_argument("--snap-every", type=float, default=0.0,
                   help="auto-save one annotated frame per camera every N seconds (0 = off)")
    p.add_argument("--weather", default="clear", help="weather condition (field 20)")
    p.add_argument("--lanes", type=int, default=3, help="lane count for lane_id/density")
    p.add_argument("--px-per-meter", type=float, default=25.0,
                   help="calibration: pixels per real-world meter for speed")
    args = p.parse_args()

    cams = args.cam or find_cameras()
    if not cams:
        print("No cameras found. Open iVCam / check Windows camera privacy.")
        return 1

    readers = {i: CameraReader(i) for i in cams}
    failed = [i for i, r in readers.items() if not r.ok]
    for i in failed:
        print(f"Failed to open camera {i} on any backend (iVCam not running / iPhone not connected?)")
        readers.pop(i)
    if not readers:
        print("No cameras could be opened. Start the iVCam app on the iPhone, "
              "then check Windows camera privacy settings.")
        return 1
    for r in readers.values():
        r.start()
    print(f"cameras: {list(readers)} -> capturing for "
          f"{'forever (q to stop)' if args.duration <= 0 else f'{args.duration:.0f}s'}")

    detectors: dict[int, CameraDetector] = {}
    if args.detect:
        for k, i in enumerate(readers):
            detectors[i] = CameraDetector(args.model, args.conf, args.lanes,
                                           args.px_per_meter,
                                           stagger=(DET_INTERVAL / 2 if k % 2 else 0.0))
        print(f"model: {args.model} | lanes: {args.lanes} | "
              f"px/m: {args.px_per_meter} | weather: {args.weather}")

    out_path = ROOT / args.out
    out_path.parent.mkdir(parents=True, exist_ok=True)
    log_f = out_path.open("a", encoding="utf-8")
    snap_dir = ROOT / args.snap_dir

    prev_frames = {i: readers[i].frames for i in readers}
    last_snap = {i: 0.0 for i in readers}
    last_frames: dict[int, np.ndarray] = {}
    t0 = time.monotonic()
    last_tick = t0
    ingest_total = 0

    try:
        while True:
            now = time.monotonic()
            if args.duration > 0 and now - t0 >= args.duration:
                break

            for i, r in readers.items():
                frame = r.latest()
                if frame is None:
                    continue
                if i in detectors:
                    frame, res = detectors[i].process(frame, now)
                last_frames[i] = frame
                if args.snap_every > 0 and now - last_snap[i] >= args.snap_every:
                    save_frame(snap_dir, f"cam{i}", frame)
                    last_snap[i] = now
                if args.show:
                    cv2.imshow(f"cam {i}", frame)
            key = cv2.waitKey(1) & 0xFF if args.show else 0xFF
            if args.show and key == ord("q"):
                break
            if key == ord("s"):
                for i, frame in last_frames.items():
                    save_frame(snap_dir, f"cam{i}", frame)

            if now - last_tick >= 1.0:
                elapsed = now - last_tick
                cams_rec = {}
                for i in readers:
                    fps = round((readers[i].frames - prev_frames[i]) / elapsed, 1)
                    prev_frames[i] = readers[i].frames
                    if i in detectors:
                        res = detectors[i].last_result
                        cams_rec[str(i)] = {
                            "fps": fps,
                            "read_fail": readers[i].read_fail,
                            **res,  # detections + traffic (fields 10-19)
                        }
                        t = res["traffic"]
                        print(f"[{now - t0:5.1f}s] cam{i}: in={t['count_in']} out={t['count_out']} "
                              f"active={t['active']} dens={t['traffic_density']} "
                              f"{t['congestion_level']} {t['avg_speed_kmh']}km/h @ {fps} fps")
                    else:
                        cams_rec[str(i)] = {"fps": fps, "read_fail": readers[i].read_fail,
                                            "detections": [], "traffic": {}}
                ingest_total = sum(c.get("traffic", {}).get("count_in", 0)
                                   for c in cams_rec.values())
                record = {
                    "ts": round(time.time(), 3),
                    "elapsed_s": round(now - t0, 1),
                    "weather": args.weather,          # 20
                    "cams": cams_rec,
                }
                log_f.write(json.dumps(record) + "\n")
                log_f.flush()
                if args.ingest:
                    try:
                        ingest(ingest_total, any(
                            c.get("traffic", {}).get("active", 0) for c in cams_rec.values()))
                    except Exception as e:
                        print(f"ingest failed: {e}")
                        args.ingest = False
                last_tick = now
    except KeyboardInterrupt:
        pass
    finally:
        for r in readers.values():
            r.stop()
        log_f.close()
        if args.show:
            cv2.destroyAllWindows()

    print(f"\ncaptured {round(time.monotonic() - t0)}s -> {out_path}")
    print(f"weather={args.weather}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
