"""Dual-camera real-time test: laptop webcam + iPhone (iVCam), YOLO26 detection.

Usage:
    python scripts/dual_camera_live.py                 # raw side-by-side view
    python scripts/dual_camera_live.py --detect        # YOLO26 vehicle detection
    python scripts/dual_camera_live.py --detect --ingest   # push vehicle count to backend
    python scripts/dual_camera_live.py --detect --snap-every 5   # auto-save JPGs every 5 s
    python scripts/dual_camera_live.py --model yolo26s.pt  # bigger model
    python scripts/dual_camera_live.py --laptop 0 --iphone 1 --detect

Keys: q = quit, s = save snapshot images
"""
import argparse
import sys
import time
from pathlib import Path

import cv2
import numpy as np
import requests

from camera_utils import find_cameras, open_camera

INGEST_URL = "http://127.0.0.1:8050/api/live/ingest"
DEFAULT_SNAP_DIR = Path(__file__).resolve().parent.parent / "snapshots" / "live_images"

# COCO vehicle classes: bicycle, car, motorcycle, bus, truck
VEHICLE_CLASSES = {2, 3, 5, 7}
CLASS_NAMES = {2: "car", 3: "motorcycle", 5: "bus", 7: "truck"}


def save_frame(snap_dir: Path, tag: str, frame: np.ndarray) -> Path:
    snap_dir.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d_%H%M%S") + f"_{int(time.time() * 1000) % 1000:03d}"
    path = snap_dir / f"{stamp}_{tag}.jpg"
    cv2.imwrite(str(path), frame)
    print(f"saved snapshot: {path}")
    return path


class VehicleDetector:
    """YOLO26 vehicle detector shared across both camera streams."""

    def __init__(self, model_name: str = "yolo26n.pt", conf: float = 0.35):
        from ultralytics import YOLO

        self.model = YOLO(model_name)
        self.conf = conf
        self.total_events = 0
        self._last_count_t = 0.0

    def count(self, frame: np.ndarray) -> tuple[np.ndarray, int]:
        results = self.model.predict(frame, conf=self.conf, verbose=False)[0]
        n = 0
        if results.boxes is not None:
            for box in results.boxes:
                cls = int(box.cls[0])
                if cls not in VEHICLE_CLASSES:
                    continue
                n += 1
                x1, y1, x2, y2 = map(int, box.xyxy[0])
                label = CLASS_NAMES.get(cls, str(cls))
                cv2.rectangle(frame, (x1, y1), (x2, y2), (0, 255, 0), 2)
                cv2.putText(frame, label, (x1, max(20, y1 - 6)),
                            cv2.FONT_HERSHEY_SIMPLEX, 0.55, (0, 255, 0), 2)
        # count one detection event per second max, shared across cameras
        now = time.monotonic()
        if n and now - self._last_count_t >= 1.0:
            self.total_events += 1
            self._last_count_t = now
        return frame, n


def get_device_key() -> str | None:
    from pathlib import Path

    key_path = Path(__file__).resolve().parent.parent / "backend" / ".device_key"
    if key_path.exists():
        return key_path.read_text(encoding="utf-8").strip()
    try:
        r = requests.get(
            "http://127.0.0.1:8050/api/live/device-key",
            headers={"Authorization": "Bearer __probe__"},
            timeout=2,
        )
        return r.json().get("device_key")
    except Exception:
        return None


def main() -> int:
    p = argparse.ArgumentParser(description="Laptop + iPhone dual-camera YOLO26 live test")
    p.add_argument("--laptop", type=int, default=None)
    p.add_argument("--iphone", type=int, default=None)
    p.add_argument("--detect", action="store_true", help="YOLO26 vehicle detection overlay")
    p.add_argument("--model", default="yolo26n.pt", help="yolo26n.pt | yolo26s.pt | ...")
    p.add_argument("--conf", type=float, default=0.35)
    p.add_argument("--ingest", action="store_true", help="POST vehicle count to backend")
    p.add_argument("--width", type=int, default=640)
    p.add_argument("--snap-dir", default=str(DEFAULT_SNAP_DIR),
                   help="folder for saved JPG snapshots")
    p.add_argument("--snap-every", type=float, default=0.0,
                   help="auto-save one annotated frame per camera every N seconds (0 = off)")
    args = p.parse_args()

    if args.laptop is None or args.iphone is None:
        cams = find_cameras()
        print(f"Cameras found: {cams}")
        if not cams:
            print("No cameras. Open iVCam client and check Windows camera privacy.")
            return 1
        if args.laptop is None:
            args.laptop = cams[0]
        if args.iphone is None:
            args.iphone = next((i for i in cams if i != args.laptop), cams[-1])

    detector = None
    if args.detect:
        print(f"Loading {args.model} ...")
        detector = VehicleDetector(args.model, args.conf)

    laptop, laptop_be = open_camera(args.laptop)
    iphone, iphone_be = open_camera(args.iphone)
    for name, cap, idx, be in (("laptop", laptop, args.laptop, laptop_be),
                               ("iphone (iVCam)", iphone, args.iphone, iphone_be)):
        if cap is not None:
            print(f"{name} opened at index {idx} via {be}")
        else:
            print(f"WARNING: failed to open {name} camera index {idx} on any backend "
                  f"(is the iVCam app running on the iPhone?)")
    if laptop is None and iphone is None:
        print("No cameras could be opened. Start iVCam on the iPhone and retry.")
        return 1
    if laptop is None:
        laptop = iphone
        print("Continuing with iPhone camera only")
    if iphone is None:
        iphone = laptop
        print("Continuing with laptop camera only")

    key = get_device_key() if args.ingest else None
    last_ingest = 0.0
    last_snap = 0.0
    n_laptop = n_iphone = 0
    frame_skip = 0
    snap_dir = Path(args.snap_dir)

    while True:
        ok1, f1 = laptop.read()
        ok2, f2 = iphone.read()

        # run YOLO every other frame to keep both streams responsive on CPU
        run_det = detector is not None and frame_skip % 2 == 0
        frame_skip += 1
        annotated: dict[str, np.ndarray] = {}

        if ok1:
            if run_det:
                f1, n_laptop = detector.count(f1)
            if detector:
                cv2.putText(f1, f"vehicles:{n_laptop} total:{detector.total_events}",
                            (10, 30), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (0, 255, 255), 2)
            annotated["laptop"] = f1
            show1 = cv2.resize(f1, (args.width, int(args.width * 9 / 16)))
            cv2.imshow("laptop", show1)
        if ok2:
            if run_det:
                f2, n_iphone = detector.count(f2)
            if detector:
                cv2.putText(f2, f"vehicles:{n_iphone} total:{detector.total_events}",
                            (10, 30), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (0, 255, 255), 2)
            annotated["iphone"] = f2
            show2 = cv2.resize(f2, (args.width, int(args.width * 9 / 16)))
            cv2.imshow("iphone (iVCam)", show2)

        if args.snap_every > 0 and time.monotonic() - last_snap >= args.snap_every:
            for tag, frame in annotated.items():
                save_frame(snap_dir, tag, frame)
            last_snap = time.monotonic()

        if args.ingest and key and detector and time.monotonic() - last_ingest >= 1.0:
            ir_total = detector.total_events
            try:
                requests.post(
                    INGEST_URL,
                    json={
                        "device_id": "dual-cam-yolo",
                        "ir_total": ir_total,
                        "ultrasonic": 1 if (n_laptop + n_iphone) else 0,
                        "temp_c": 24.5,
                    },
                    headers={"X-Device-Key": key},
                    timeout=2,
                )
            except Exception as e:
                print(f"ingest failed (backend up?): {e}")
                args.ingest = False
            last_ingest = time.monotonic()

        k = cv2.waitKey(1) & 0xFF
        if k == ord("q"):
            break
        if k == ord("s"):
            for tag, frame in annotated.items():
                save_frame(snap_dir, tag, frame)
            print(f"laptop vehicles={n_laptop}, iphone vehicles={n_iphone}, "
                  f"event total={detector.total_events if detector else 'n/a'}")

    laptop.release()
    if iphone is not laptop:
        iphone.release()
    cv2.destroyAllWindows()
    return 0


if __name__ == "__main__":
    sys.exit(main())
