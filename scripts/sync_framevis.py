#!/usr/bin/env python3
"""Sync anonymized busy sessions (Sáng/Chiều/Tối) from a Google Calendar ICS feed
into busy-calendar.json for ONFRAME. No client names, phones, or notes are stored."""

from __future__ import annotations

import json
import os
import re
import sys
import urllib.request
from datetime import date, datetime, time, timedelta
from zoneinfo import ZoneInfo

TZ = ZoneInfo("Asia/Ho_Chi_Minh")
OUT_PATH = os.environ.get("OUT_PATH", "busy-calendar.json")
ICS_URL = os.environ.get("FRAMEVIS_ICS_URL", "").strip()
STAFF_FILTER = os.environ.get("STAFF_FILTER", "ONFRAME.Krabbe").strip()
DAYS_AHEAD = int(os.environ.get("DAYS_AHEAD", "180"))
IGNORE_STATUS_RE = re.compile(r"trạng\s*thái\s*:[^\n]*(hủy|huỷ|cancel)", re.IGNORECASE)


def unfold_ics(text: str) -> list[str]:
    lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    out: list[str] = []
    for line in lines:
        if line.startswith((" ", "\t")) and out:
            out[-1] += line[1:]
        else:
            out.append(line)
    return out


def unescape_ics(val: str) -> str:
    return (
        val.replace("\\n", "\n")
        .replace("\\N", "\n")
        .replace("\\,", ",")
        .replace("\\;", ";")
        .replace("\\\\", "\\")
    )


def parse_dt(raw_key: str, val: str) -> tuple[datetime, bool]:
    """Return (aware datetime in Asia/Ho_Chi_Minh, is_all_day)."""
    params = raw_key.split(";")[1:]
    tzid = None
    is_date = False
    for p in params:
        if p.upper() == "VALUE=DATE":
            is_date = True
        elif p.upper().startswith("TZID="):
            tzid = p.split("=", 1)[1].strip()

    val = val.strip()
    if is_date or (len(val) == 8 and val.isdigit()):
        d = date(int(val[0:4]), int(val[4:6]), int(val[6:8]))
        return datetime.combine(d, time.min, tzinfo=TZ), True

    if val.endswith("Z"):
        dt = datetime.strptime(val, "%Y%m%dT%H%M%SZ").replace(tzinfo=ZoneInfo("UTC"))
        return dt.astimezone(TZ), False

    dt = datetime.strptime(val[:15], "%Y%m%dT%H%M%S")
    try:
        src_tz = ZoneInfo(tzid) if tzid else TZ
    except Exception:
        src_tz = TZ
    return dt.replace(tzinfo=src_tz).astimezone(TZ), False


def add_event_to_masks(
    masks: dict[str, int],
    start_dt: datetime,
    end_dt: datetime,
    is_all_day: bool,
    today: date,
    limit: date,
) -> None:
    if is_all_day:
        last_day = (end_dt - timedelta(minutes=1)).date()
        cur = start_dt.date()
        while cur <= last_day:
            if today <= cur <= limit:
                masks[cur.isoformat()] = 7
            cur += timedelta(days=1)
        return

    if end_dt <= start_dt:
        end_dt = start_dt + timedelta(minutes=1)

    cur = start_dt.date()
    last_day = end_dt.date()
    while cur <= last_day:
        if today <= cur <= limit:
            day_start = datetime.combine(cur, time.min, tzinfo=TZ)
            day_end = day_start + timedelta(days=1)
            s = max(start_dt, day_start)
            e = min(end_dt, day_end)
            if e > s:
                s_min = (s - day_start).total_seconds() / 60.0
                e_min = (e - day_start).total_seconds() / 60.0
                mk = 0
                if s_min < 720 and e_min > 0:
                    mk |= 1  # Sáng (<12h)
                if s_min < 1080 and e_min > 720:
                    mk |= 2  # Chiều (12h-18h)
                if s_min < 1440 and e_min > 1080:
                    mk |= 4  # Tối (>=18h)
                if mk:
                    key = cur.isoformat()
                    masks[key] = masks.get(key, 0) | mk
        cur += timedelta(days=1)


def parse_ics_to_busy(ics_text: str) -> dict[str, int]:
    now_vn = datetime.now(TZ)
    today = now_vn.date()
    limit = today + timedelta(days=DAYS_AHEAD)
    masks: dict[str, int] = {}

    in_ev = False
    ev: dict[str, tuple[str, str]] = {}

    for line in unfold_ics(ics_text):
        if line == "BEGIN:VEVENT":
            in_ev = True
            ev = {}
            continue
        if line == "END:VEVENT":
            in_ev = False
            status = ev.get("STATUS", ("", ""))[1].upper()
            if status == "CANCELLED":
                continue
            desc = unescape_ics(ev.get("DESCRIPTION", ("", ""))[1])
            summary = unescape_ics(ev.get("SUMMARY", ("", ""))[1])
            if desc and IGNORE_STATUS_RE.search(desc):
                continue
            # Filter by staff only when description contains a Nhân sự field (works with free/busy feeds too)
            if STAFF_FILTER and re.search(r"nhân\s*sự\s*:", desc, re.IGNORECASE):
                if STAFF_FILTER.lower() not in (summary + "\n" + desc).lower():
                    continue
            if "DTSTART" not in ev:
                continue
            try:
                s_key, s_val = ev["DTSTART"]
                start_dt, all_day = parse_dt(s_key, s_val)
                if "DTEND" in ev:
                    e_key, e_val = ev["DTEND"]
                    end_dt, _ = parse_dt(e_key, e_val)
                else:
                    end_dt = start_dt + (timedelta(days=1) if all_day else timedelta(hours=1))
                add_event_to_masks(masks, start_dt, end_dt, all_day, today, limit)
            except Exception as exc:
                print(f"Skipping unparseable event: {exc}", file=sys.stderr)
            continue
        if in_ev and ":" in line:
            k, v = line.split(":", 1)
            base = k.split(";", 1)[0].upper()
            ev[base] = (k, v)

    return dict(sorted(masks.items()))


def main() -> int:
    if not ICS_URL:
        print("FRAMEVIS_ICS_URL is not configured; skipping sync.")
        return 0

    req = urllib.request.Request(ICS_URL, headers={"User-Agent": "ONFRAME-Sync/1.0"})
    with urllib.request.urlopen(req, timeout=20) as resp:
        ics_text = resp.read().decode("utf-8", errors="replace")

    busy = parse_ics_to_busy(ics_text)

    # Compare only the busy map so we don't make empty timestamp-only commits
    prev_busy = None
    if os.path.exists(OUT_PATH):
        try:
            with open(OUT_PATH, "r", encoding="utf-8") as f:
                prev_busy = json.load(f).get("busy")
        except Exception:
            prev_busy = None

    if prev_busy == busy:
        print(f"No schedule changes ({len(busy)} busy dates).")
        return 0

    payload = {
        "updatedAt": datetime.now(TZ).isoformat(timespec="seconds"),
        "source": "FrameVis Bookings",
        "busy": busy,
    }
    with open(OUT_PATH, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
        f.write("\n")

    print(f"Updated {OUT_PATH} with {len(busy)} busy dates.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
