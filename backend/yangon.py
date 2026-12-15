"""Yangon GPS traffic monitoring map backend.

This module is an additive layer on top of the existing dashboard. It does not
run any detection or tracking code of its own. Traffic values are read from the
same JSONL records produced by ``scripts/camera_capture.py`` and joined, by
camera ID, to a registry of manually verified installation coordinates.

Routes (all require at least the viewer role; writes require admin):
    GET    /api/yangon/config
    GET    /api/yangon/map
    GET    /api/yangon/cameras
    GET    /api/yangon/township-stats
    GET    /api/yangon/camera-stats
    GET    /api/yangon/history
    POST   /api/yangon/cameras
    PUT    /api/yangon/cameras/{camera_id}
    DELETE /api/yangon/cameras/{camera_id}
    POST   /api/yangon/townships
    DELETE /api/yangon/townships/{name}
    POST   /api/yangon/areas
    DELETE /api/yangon/areas/{name}

Coordinates are WGS84 decimal degrees (EPSG:4326). No camera coordinates are
pre-seeded: an administrator must enter verified installation coordinates.
"""
from __future__ import annotations

import copy
import json
import math
import re
import threading
import time
from collections import Counter
from datetime import date as date_cls, datetime, time as time_cls
from pathlib import Path
from typing import Optional
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field

from .auth import require

ROOT = Path(__file__).resolve().parent.parent
CONFIG_PATH = ROOT / "configs" / "yangon_map.json"
CAMERA_LOG_PATHS = (
    ROOT / "snapshots" / "ivcam_live.jsonl",
    ROOT / "snapshots" / "camera_log.jsonl",
)

TIMEZONE_NAME = "Asia/Yangon"
TZ = ZoneInfo(TIMEZONE_NAME)
OFFLINE_AFTER_SECONDS = 30.0
MAX_RECORDS = 50000

DEFAULT_TOWNSHIPS = [
    "Kyauktada",
    "Latha",
    "Lanmadaw",
    "Botahtaung",
    "Pazundaung",
    "Sanchaung",
    "Kamayut",
    "Hlaing",
    "Tamwe",
    "Yankin",
    "Thingangyun",
    "Mayangone",
    "Insein",
    "North Dagon",
    "South Dagon",
]

DEFAULT_LOCATION_CATEGORIES = [
    "Downtown Yangon",
    "Sule Pagoda Area",
    "Yangon City Hall Area",
    "Botahtaung",
    "Pazundaung",
    "Lanmadaw",
    "Latha",
    "Kyauktada",
    "Sanchaung",
    "Kamayut",
    "Hlaing",
    "Tamwe",
    "Thingangyun",
    "Yankin",
    "Mayangone",
    "Insein",
    "North Dagon",
    "South Dagon",
]

DEFAULT_CONFIG = {
    "timezone": TIMEZONE_NAME,
    "coordinate_system": "WGS84 (EPSG:4326)",
    "gps_format": "Decimal Degrees",
    "map": {
        "location": "Yangon, Myanmar",
        "center_lat": 16.8661,
        "center_lon": 96.1951,
        "zoom": 12,
        "min_zoom": 9,
        "max_zoom": 19,
        "tile_url": "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
        "attribution": "&copy; OpenStreetMap contributors",
    },
    "townships": DEFAULT_TOWNSHIPS,
    "location_categories": DEFAULT_LOCATION_CATEGORIES,
    "cameras": [],
}

CAMERA_ID_RE = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")

_CONFIG_LOCK = threading.RLock()
_CACHE_LOCK = threading.RLock()
_RECORD_CACHE: dict = {"path": None, "mtime": None, "size": None, "records": []}


# ---------------- Configuration persistence ----------------


def _ensure_config() -> None:
    if CONFIG_PATH.exists():
        return
    CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    CONFIG_PATH.write_text(json.dumps(DEFAULT_CONFIG, indent=2) + "\n", encoding="utf-8")


def _load_config() -> dict:
    _ensure_config()
    try:
        with open(CONFIG_PATH, encoding="utf-8") as f:
            config = json.load(f)
    except (OSError, json.JSONDecodeError) as exc:
        raise HTTPException(status_code=500, detail=f"Invalid Yangon map config: {exc}")

    if not isinstance(config, dict):
        raise HTTPException(status_code=500, detail="Invalid Yangon map config: expected an object")
    base = copy.deepcopy(DEFAULT_CONFIG)
    for key, value in base.items():
        config.setdefault(key, value)
    if not isinstance(config.get("townships"), list):
        config["townships"] = list(DEFAULT_TOWNSHIPS)
    if not isinstance(config.get("location_categories"), list):
        config["location_categories"] = list(DEFAULT_LOCATION_CATEGORIES)
    if not isinstance(config.get("cameras"), list):
        config["cameras"] = []
    config["timezone"] = TIMEZONE_NAME
    return config


def _save_config(config: dict) -> None:
    CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = CONFIG_PATH.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")
    tmp.replace(CONFIG_PATH)


def _now_iso() -> str:
    return datetime.now(TZ).isoformat(timespec="seconds")


def _iso_local(epoch: float) -> str:
    return datetime.fromtimestamp(epoch, TZ).isoformat(timespec="seconds")


def _display_local(epoch: float) -> str:
    return datetime.fromtimestamp(epoch, TZ).strftime("%Y-%m-%d %H:%M:%S")


def _clean_text(value: Optional[str], *, field: str, required: bool = False, max_len: int = 120) -> str:
    text = (value or "").strip()
    if required and not text:
        raise HTTPException(status_code=400, detail=f"{field} is required")
    if len(text) > max_len:
        raise HTTPException(status_code=400, detail=f"{field} must be at most {max_len} characters")
    return text


def _validate_camera_id(camera_id: str) -> str:
    camera_id = (camera_id or "").strip()
    if not CAMERA_ID_RE.match(camera_id):
        raise HTTPException(
            status_code=400,
            detail="Camera ID must be 1-64 chars: letters, digits, underscore, dot or hyphen",
        )
    return camera_id


def _validate_coordinates(latitude: float, longitude: float) -> tuple[float, float]:
    try:
        lat = float(latitude)
        lon = float(longitude)
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="Latitude and longitude must be numeric")
    if not math.isfinite(lat) or not math.isfinite(lon):
        raise HTTPException(status_code=400, detail="Latitude and longitude must be finite numbers")
    if not (-90.0 <= lat <= 90.0):
        raise HTTPException(status_code=400, detail="Latitude must be between -90 and 90")
    if not (-180.0 <= lon <= 180.0):
        raise HTTPException(status_code=400, detail="Longitude must be between -180 and 180")
    return round(lat, 6), round(lon, 6)


def _canonical_township(config: dict, township: str) -> str:
    township = _clean_text(township, field="Township", required=True, max_len=80)
    for known in config["townships"]:
        if str(known).casefold() == township.casefold():
            return str(known)
    raise HTTPException(
        status_code=400,
        detail=f"Unknown township '{township}'. Add it to the township list first.",
    )


def _find_camera(config: dict, camera_id: str) -> Optional[dict]:
    for camera in config["cameras"]:
        if str(camera.get("camera_id")) == camera_id:
            return camera
    return None


# ---------------- Request models ----------------


class CameraCreate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    camera_id: str = Field(min_length=1, max_length=64)
    name: str = Field(min_length=1, max_length=80)
    township: str = Field(min_length=1, max_length=80)
    road_name: str = Field(default="", max_length=120)
    latitude: float = Field(ge=-90, le=90, allow_inf_nan=False)
    longitude: float = Field(ge=-180, le=180, allow_inf_nan=False)
    area: Optional[str] = Field(default=None, max_length=80)
    enabled: bool = True


class CameraUpdate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    name: Optional[str] = Field(default=None, min_length=1, max_length=80)
    township: Optional[str] = Field(default=None, min_length=1, max_length=80)
    road_name: Optional[str] = Field(default=None, max_length=120)
    latitude: Optional[float] = Field(default=None, ge=-90, le=90, allow_inf_nan=False)
    longitude: Optional[float] = Field(default=None, ge=-180, le=180, allow_inf_nan=False)
    area: Optional[str] = Field(default=None, max_length=80)
    enabled: Optional[bool] = None


class TownshipCreate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    name: str = Field(min_length=1, max_length=80)


class AreaCreate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    name: str = Field(min_length=1, max_length=80)


# ---------------- Existing camera log integration ----------------


def _active_log_path() -> Optional[Path]:
    candidates = [
        path for path in CAMERA_LOG_PATHS
        if path.exists() and path.stat().st_size > 0
    ]
    if not candidates:
        return None
    return max(candidates, key=lambda path: path.stat().st_mtime)


def _load_records() -> list[dict]:
    """Read the existing live camera JSONL log, caching by size + mtime.

    This only reads files already written by the capture process. It never
    starts, blocks, or writes to the detection pipeline.
    """
    path = _active_log_path()
    if path is None:
        return []

    try:
        stat = path.stat()
    except OSError:
        return []

    with _CACHE_LOCK:
        if (
            _RECORD_CACHE["path"] == str(path)
            and _RECORD_CACHE["mtime"] == stat.st_mtime
            and _RECORD_CACHE["size"] == stat.st_size
        ):
            return list(_RECORD_CACHE["records"])

        records: list[dict] = []
        try:
            with open(path, encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        record = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if isinstance(record, dict):
                        records.append(record)
        except OSError:
            return list(_RECORD_CACHE["records"])

        records = records[-MAX_RECORDS:]
        _RECORD_CACHE.update({
            "path": str(path),
            "mtime": stat.st_mtime,
            "size": stat.st_size,
            "records": records,
        })
        return list(records)


def _latest_by_camera(records: list[dict]) -> dict[str, tuple[dict, dict]]:
    latest: dict[str, tuple[dict, dict]] = {}
    for record in reversed(records):
        cams = record.get("cams")
        if not isinstance(cams, dict):
            continue
        for camera_id, payload in cams.items():
            if camera_id in latest or not isinstance(payload, dict):
                continue
            latest[str(camera_id)] = (record, payload)
    return latest


def _marker_color(online: bool, level: Optional[str]) -> str:
    if not online:
        return "gray"
    if level == "jammed":
        return "red"
    if level in ("heavy", "moderate"):
        return "yellow"
    if level in ("free", "light"):
        return "green"
    return "gray"


def _classes_from_detections(detections: list) -> dict[str, int]:
    counter: Counter = Counter()
    for detection in detections or []:
        if isinstance(detection, dict):
            counter[str(detection.get("class") or "unknown")] += 1
    return dict(counter)


def _camera_rows(config: dict) -> list[dict]:
    records = _load_records()
    latest = _latest_by_camera(records)
    now = time.time()
    rows: list[dict] = []

    for camera in config["cameras"]:
        camera_id = str(camera.get("camera_id"))
        latest_pair = latest.get(camera_id)
        enabled = bool(camera.get("enabled", True))
        record, payload = latest_pair if latest_pair else (None, None)
        traffic = (payload or {}).get("traffic") if isinstance(payload, dict) else {}
        if not isinstance(traffic, dict):
            traffic = {}
        detections = (payload or {}).get("detections") if isinstance(payload, dict) else []
        if not isinstance(detections, list):
            detections = []

        ts_raw = (record or {}).get("ts") if isinstance(record, dict) else None
        try:
            ts = float(ts_raw) if ts_raw is not None else None
        except (TypeError, ValueError):
            ts = None

        has_data = record is not None and ts is not None
        age = max(0.0, now - ts) if has_data else None
        online = bool(enabled and has_data and age is not None and age <= OFFLINE_AFTER_SECONDS)

        if not enabled:
            status_reason = "disabled by administrator"
        elif not has_data:
            status_reason = "no traffic records received"
        elif not online:
            status_reason = f"last record {round(age or 0)}s ago"
        else:
            status_reason = "receiving traffic records"

        level = traffic.get("congestion_level")
        level = str(level) if level is not None else None
        classes = _classes_from_detections(detections)

        rows.append({
            "camera_id": camera_id,
            "name": camera.get("name") or camera_id,
            "township": camera.get("township"),
            "area": camera.get("area"),
            "road_name": camera.get("road_name"),
            "latitude": camera.get("latitude"),
            "longitude": camera.get("longitude"),
            "enabled": enabled,
            "camera_status": "online" if online else "offline",
            "status_reason": status_reason,
            "data_available": has_data,
            "missing_data": not has_data,
            "marker_color": _marker_color(online, level),
            "ts": ts,
            "last_updated": _iso_local(ts) if ts is not None else None,
            "last_updated_display": _display_local(ts) if ts is not None else None,
            "last_updated_epoch": ts,
            "age_seconds": round(age, 1) if age is not None else None,
            "elapsed_s": (record or {}).get("elapsed_s") if isinstance(record, dict) else None,
            "weather": (record or {}).get("weather") if isinstance(record, dict) else None,
            "vehicle_count": traffic.get("count_in"),
            "count_in": traffic.get("count_in"),
            "count_out": traffic.get("count_out"),
            "active": traffic.get("active"),
            "traffic_density": traffic.get("traffic_density"),
            "occupancy": traffic.get("occupancy"),
            "congestion_level": level,
            "avg_speed_kmh": traffic.get("avg_speed_kmh"),
            "detections_count": len(detections),
            "classes": classes,
        })

    return rows


def _known_values(rows: list[dict], field: str) -> list[float]:
    values: list[float] = []
    for row in rows:
        value = row.get(field)
        if value is None:
            continue
        try:
            values.append(float(value))
        except (TypeError, ValueError):
            continue
    return values


def _mean(values: list[float]) -> Optional[float]:
    return round(sum(values) / len(values), 2) if values else None


def _map_payload(config: dict, township: Optional[str] = None) -> dict:
    rows = _camera_rows(config)
    if township:
        rows = [row for row in rows if str(row.get("township") or "").casefold() == township.casefold()]

    online = sum(1 for row in rows if row["camera_status"] == "online")
    with_data = sum(1 for row in rows if row["data_available"])
    return {
        "generated_at": _now_iso(),
        "timezone": TIMEZONE_NAME,
        "map": config["map"],
        "coordinate_system": config.get("coordinate_system"),
        "gps_format": config.get("gps_format"),
        "townships": config["townships"],
        "location_categories": config["location_categories"],
        "cameras": rows,
        "summary": {
            "registered_cameras": len(rows),
            "online_cameras": online,
            "offline_cameras": len(rows) - online,
            "cameras_with_data": with_data,
            "cameras_missing_data": len(rows) - with_data,
        },
        "note": "Registered cameras require manually verified installation coordinates.",
    }


# ---------------- Routes ----------------


router = APIRouter(prefix="/api/yangon", dependencies=[Depends(require("viewer"))])


@router.get("/config")
def yangon_config() -> dict:
    config = _load_config()
    return {
        "timezone": TIMEZONE_NAME,
        "coordinate_system": config.get("coordinate_system"),
        "gps_format": config.get("gps_format"),
        "map": config["map"],
        "townships": config["townships"],
        "location_categories": config["location_categories"],
        "cameras": config["cameras"],
        "note": "No camera coordinates are pre-seeded; enter verified installation coordinates.",
    }


@router.get("/map")
def yangon_map(township: Optional[str] = Query(default=None, max_length=80)) -> dict:
    return _map_payload(_load_config(), township)


@router.get("/cameras")
def yangon_cameras() -> dict:
    config = _load_config()
    return {"timezone": TIMEZONE_NAME, "cameras": _camera_rows(config)}


@router.get("/township-stats")
def yangon_township_stats() -> dict:
    config = _load_config()
    rows = _camera_rows(config)
    stats: list[dict] = []

    for township in config["townships"]:
        subset = [row for row in rows if str(row.get("township") or "") == township]
        with_data = [row for row in subset if row["data_available"]]
        free = sum(1 for row in with_data if row["marker_color"] == "green")
        heavy = sum(1 for row in with_data if row["marker_color"] == "yellow")
        jammed = sum(1 for row in with_data if row["marker_color"] == "red")
        vehicle_counts = [row["vehicle_count"] for row in with_data if row.get("vehicle_count") is not None]
        stats.append({
            "township": township,
            "registered_cameras": len(subset),
            "online_cameras": sum(1 for row in subset if row["camera_status"] == "online"),
            "offline_cameras": sum(1 for row in subset if row["camera_status"] == "offline"),
            "cameras_with_data": len(with_data),
            "cameras_missing_data": len(subset) - len(with_data),
            "data_available": bool(with_data),
            "total_detected_vehicles": sum(vehicle_counts) if vehicle_counts else None,
            "avg_speed_kmh": _mean(_known_values(with_data, "avg_speed_kmh")),
            "avg_occupancy": _mean(_known_values(with_data, "occupancy")),
            "free_locations": free,
            "heavy_locations": heavy,
            "jammed_locations": jammed,
        })

    return {
        "generated_at": _now_iso(),
        "timezone": TIMEZONE_NAME,
        "townships": stats,
        "note": "Missing camera data is reported as null/unknown, not as zero traffic.",
    }


@router.get("/camera-stats")
def yangon_camera_stats(township: Optional[str] = Query(default=None, max_length=80)) -> dict:
    config = _load_config()
    rows = _camera_rows(config)
    if township:
        rows = [row for row in rows if str(row.get("township") or "").casefold() == township.casefold()]
    return {
        "generated_at": _now_iso(),
        "timezone": TIMEZONE_NAME,
        "cameras": rows,
    }


@router.get("/history")
def yangon_history(
    township: Optional[str] = Query(default=None, max_length=80),
    camera_id: Optional[str] = Query(default=None, max_length=64),
    date: Optional[str] = Query(default=None, max_length=10, description="YYYY-MM-DD in Asia/Yangon"),
    start_time: Optional[str] = Query(default=None, max_length=8, description="HH:MM in Asia/Yangon"),
    end_time: Optional[str] = Query(default=None, max_length=8, description="HH:MM in Asia/Yangon"),
    limit: int = Query(default=5000, ge=1, le=20000),
) -> dict:
    config = _load_config()
    selected = list(config["cameras"])
    if township:
        selected = [
            camera for camera in selected
            if str(camera.get("township") or "").casefold() == township.casefold()
        ]
    if camera_id:
        selected = [camera for camera in selected if str(camera.get("camera_id")) == camera_id]
    selected_ids = {str(camera.get("camera_id")) for camera in selected}
    by_id = {str(camera.get("camera_id")): camera for camera in selected}

    start_ts, end_ts = _history_bounds(date, start_time, end_time)
    records = _load_records()
    points: list[dict] = []
    trend: dict[float, dict] = {}

    for record in records:
        try:
            record_ts = float(record.get("ts"))
        except (TypeError, ValueError):
            continue
        if record_ts < start_ts or record_ts > end_ts:
            continue

        cams = record.get("cams")
        if not isinstance(cams, dict):
            continue
        for cid, payload in cams.items():
            cid = str(cid)
            if cid not in selected_ids or not isinstance(payload, dict):
                continue
            traffic = payload.get("traffic")
            if not isinstance(traffic, dict):
                traffic = {}
            camera = by_id.get(cid, {})
            point = {
                "camera_id": cid,
                "camera_name": camera.get("name") or cid,
                "township": camera.get("township"),
                "road_name": camera.get("road_name"),
                "ts": record_ts,
                "local_time": _display_local(record_ts),
                "local_time_short": datetime.fromtimestamp(record_ts, TZ).strftime("%H:%M:%S"),
                "elapsed_s": record.get("elapsed_s"),
                "weather": record.get("weather"),
                "vehicle_count": traffic.get("count_in"),
                "count_in": traffic.get("count_in"),
                "count_out": traffic.get("count_out"),
                "active": traffic.get("active"),
                "traffic_density": traffic.get("traffic_density"),
                "occupancy": traffic.get("occupancy"),
                "avg_speed_kmh": traffic.get("avg_speed_kmh"),
                "congestion_level": traffic.get("congestion_level"),
                "classes": _classes_from_detections(payload.get("detections") or []),
            }
            points.append(point)

            bucket = trend.setdefault(record_ts, {
                "ts": record_ts,
                "local_time": point["local_time"],
                "local_time_short": point["local_time_short"],
                "count_in": 0,
                "active": 0,
                "occupancy": [],
                "avg_speed_kmh": [],
            })
            if point["count_in"] is not None:
                bucket["count_in"] += point["count_in"]
            if point["active"] is not None:
                bucket["active"] += point["active"]
            if point["occupancy"] is not None:
                bucket["occupancy"].append(float(point["occupancy"]))
            if point["avg_speed_kmh"] is not None:
                bucket["avg_speed_kmh"].append(float(point["avg_speed_kmh"]))

    points.sort(key=lambda point: (point["ts"], point["camera_id"]))
    points = points[-limit:]

    trend_points = []
    for ts in sorted(trend):
        bucket = trend[ts]
        trend_points.append({
            "ts": ts,
            "local_time": bucket["local_time"],
            "local_time_short": bucket["local_time_short"],
            "count_in": bucket["count_in"],
            "active": bucket["active"],
            "occupancy": _mean(bucket["occupancy"]),
            "avg_speed_kmh": _mean(bucket["avg_speed_kmh"]),
        })

    return {
        "available": bool(points),
        "timezone": TIMEZONE_NAME,
        "selected_township": township,
        "selected_camera_id": camera_id,
        "date": date,
        "start_time": start_time,
        "end_time": end_time,
        "points": points,
        "trend": trend_points[-limit:],
        "note": "No points means no matching records; missing data is not treated as zero traffic.",
    }


def _history_bounds(
    date_value: Optional[str],
    start_value: Optional[str],
    end_value: Optional[str],
) -> tuple[float, float]:
    end_dt: datetime
    if date_value:
        try:
            day = date_cls.fromisoformat(date_value)
        except ValueError:
            raise HTTPException(status_code=400, detail="date must be YYYY-MM-DD")
        try:
            start_clock = time_cls.fromisoformat(start_value) if start_value else time_cls(0, 0)
            end_clock = time_cls.fromisoformat(end_value) if end_value else time_cls(23, 59, 59, 999999)
        except ValueError:
            raise HTTPException(status_code=400, detail="start_time/end_time must be HH:MM")

        start_dt = datetime.combine(day, start_clock, tzinfo=TZ)
        end_dt = datetime.combine(day, end_clock, tzinfo=TZ)
    else:
        end_dt = datetime.now(TZ)
        start_dt = end_dt.replace(hour=0, minute=0, second=0, microsecond=0)

    if end_dt < start_dt:
        raise HTTPException(status_code=400, detail="end_time must be after start_time")
    return start_dt.timestamp(), end_dt.timestamp()


# ---------------- Admin: camera registry ----------------


@router.post("/cameras", status_code=201)
def yangon_create_camera(req: CameraCreate, _admin: dict = Depends(require("admin"))) -> dict:
    with _CONFIG_LOCK:
        config = _load_config()
        camera_id = _validate_camera_id(req.camera_id)
        if _find_camera(config, camera_id):
            raise HTTPException(status_code=409, detail=f"Camera '{camera_id}' is already registered")
        lat, lon = _validate_coordinates(req.latitude, req.longitude)
        township = _canonical_township(config, req.township)
        camera = {
            "camera_id": camera_id,
            "name": _clean_text(req.name, field="Camera name", required=True, max_len=80),
            "township": township,
            "road_name": _clean_text(req.road_name, field="Road name", max_len=120),
            "area": _clean_text(req.area, field="Location category", max_len=80) or None,
            "latitude": lat,
            "longitude": lon,
            "enabled": bool(req.enabled),
            "created_at": _now_iso(),
            "updated_at": _now_iso(),
        }
        config["cameras"].append(camera)
        _save_config(config)
        return camera


@router.put("/cameras/{camera_id}")
def yangon_update_camera(
    camera_id: str,
    req: CameraUpdate,
    _admin: dict = Depends(require("admin")),
) -> dict:
    with _CONFIG_LOCK:
        config = _load_config()
        camera_id = _validate_camera_id(camera_id)
        camera = _find_camera(config, camera_id)
        if camera is None:
            raise HTTPException(status_code=404, detail=f"Camera '{camera_id}' is not registered")

        if req.name is not None:
            camera["name"] = _clean_text(req.name, field="Camera name", required=True, max_len=80)
        if req.township is not None:
            camera["township"] = _canonical_township(config, req.township)
        if req.road_name is not None:
            camera["road_name"] = _clean_text(req.road_name, field="Road name", max_len=120)
        if req.area is not None:
            camera["area"] = _clean_text(req.area, field="Location category", max_len=80) or None
        if req.latitude is not None or req.longitude is not None:
            lat = req.latitude if req.latitude is not None else camera.get("latitude")
            lon = req.longitude if req.longitude is not None else camera.get("longitude")
            camera["latitude"], camera["longitude"] = _validate_coordinates(lat, lon)
        if req.enabled is not None:
            camera["enabled"] = bool(req.enabled)
        camera["updated_at"] = _now_iso()

        _save_config(config)
        return camera


@router.delete("/cameras/{camera_id}")
def yangon_delete_camera(camera_id: str, _admin: dict = Depends(require("admin"))) -> dict:
    with _CONFIG_LOCK:
        config = _load_config()
        camera_id = _validate_camera_id(camera_id)
        camera = _find_camera(config, camera_id)
        if camera is None:
            raise HTTPException(status_code=404, detail=f"Camera '{camera_id}' is not registered")
        config["cameras"] = [
            item for item in config["cameras"]
            if str(item.get("camera_id")) != camera_id
        ]
        _save_config(config)
        return {"deleted": camera_id}


# ---------------- Admin: townships and location categories ----------------


def _add_named_item(config: dict, key: str, name: str, label: str) -> str:
    name = _clean_text(name, field=label, required=True, max_len=80)
    if name.casefold() == "all yangon":
        raise HTTPException(status_code=400, detail="'All Yangon' is a reserved filter label")
    if any(str(item).casefold() == name.casefold() for item in config[key]):
        raise HTTPException(status_code=409, detail=f"{label} '{name}' already exists")
    config[key].append(name)
    return name


def _remove_named_item(config: dict, key: str, name: str, label: str) -> str:
    for index, item in enumerate(config[key]):
        if str(item).casefold() == name.casefold():
            config[key].pop(index)
            return str(item)
    raise HTTPException(status_code=404, detail=f"{label} '{name}' does not exist")


@router.post("/townships", status_code=201)
def yangon_add_township(req: TownshipCreate, _admin: dict = Depends(require("admin"))) -> dict:
    with _CONFIG_LOCK:
        config = _load_config()
        name = _add_named_item(config, "townships", req.name, "Township")
        _save_config(config)
        return {"township": name, "townships": config["townships"]}


@router.delete("/townships/{name}")
def yangon_delete_township(name: str, _admin: dict = Depends(require("admin"))) -> dict:
    with _CONFIG_LOCK:
        config = _load_config()
        in_use = [
            str(camera.get("camera_id")) for camera in config["cameras"]
            if str(camera.get("township") or "").casefold() == name.casefold()
        ]
        if in_use:
            raise HTTPException(
                status_code=400,
                detail=f"Township is used by cameras: {', '.join(in_use)}",
            )
        removed = _remove_named_item(config, "townships", name, "Township")
        _save_config(config)
        return {"deleted": removed, "townships": config["townships"]}


@router.post("/areas", status_code=201)
def yangon_add_area(req: AreaCreate, _admin: dict = Depends(require("admin"))) -> dict:
    with _CONFIG_LOCK:
        config = _load_config()
        name = _add_named_item(config, "location_categories", req.name, "Location category")
        _save_config(config)
        return {"area": name, "location_categories": config["location_categories"]}


@router.delete("/areas/{name}")
def yangon_delete_area(name: str, _admin: dict = Depends(require("admin"))) -> dict:
    with _CONFIG_LOCK:
        config = _load_config()
        removed = _remove_named_item(config, "location_categories", name, "Location category")
        _save_config(config)
        return {"deleted": removed, "location_categories": config["location_categories"]}
