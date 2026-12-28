import argparse
import csv
import json
import math
import sys
from itertools import groupby
from pathlib import Path
from statistics import median


def number(row, field):
    try:
        value = float(row.get(field, ""))
        if math.isfinite(value):
            return value
    except ValueError:
        pass
    raise ValueError(f"Нет корректного числа в поле {field}")


def read_csv(path, fields):
    with path.open(encoding="utf-8-sig", newline="") as stream:
        reader = csv.DictReader(stream, strict=True)
        headers = reader.fieldnames or []
        if len(headers) != len(set(headers)):
            raise ValueError("В CSV повторяются имена столбцов")
        rows = []
        previous = -1
        for row in reader:
            if None in row or None in row.values():
                raise ValueError(f"Неверная длина строки {reader.line_num}")
            for field in ("elapsed_s", *fields):
                row[field] = number(row, field)
            if row["elapsed_s"] <= previous:
                raise ValueError(f"Время не растёт в строке {reader.line_num}")
            previous = row["elapsed_s"]
            rows.append(row)
        if not rows:
            raise ValueError("Нет отсчётов в CSV")
        return rows


def physics(rows):
    if not {"physicsMode", "extendedPhysics"}.intersection(rows[0]):
        return {"requested": "unknown", "actual": "unknown"}

    markers = {(row.get("physicsMode"), row.get("extendedPhysics")) for row in rows}
    if len(markers) != 1:
        raise ValueError("Режим физики CSP меняется во время записи")
    requested, extended = markers.pop()
    if requested not in ("native", "extended") or extended not in ("0", "1"):
        raise ValueError("Неверные метки physicsMode или extendedPhysics")
    if requested == "extended" and extended != "1":
        raise ValueError("Запрошенная расширенная физика CSP выключена")
    return {"requested": requested, "actual": "extended" if extended == "1" else "native"}


def contacts(rows):
    if not {"collisionCount", "collisionDepth", "collisionRejected"}.intersection(rows[0]):
        return "unknown"
    for row in rows:
        if (number(row, "collisionCount") != 0 or number(row, "collisionDepth") > 0
                or number(row, "collisionRejected") != 0):
            return "detected"
    return "none"


def setup(row):
    fields = ("mass", "fuel", "ballast", "restrictor", "compound", "tcMode", "absMode")
    result = {field: number(row, field) for field in fields}
    result["staticPsi"] = {wheel: number(row, "staticPsi_" + wheel) for wheel in ("FL", "FR", "RL", "RR")}
    return result


def check_steering(rows, field, lock):
    step = 1.5
    if (rows[0]["elapsed_s"] > step or rows[-1]["elapsed_s"] - rows[0]["elapsed_s"] < 25
            or any(b["elapsed_s"] - a["elapsed_s"] > step for a, b in zip(rows, rows[1:]))):
        raise ValueError(f"Неполное время записи {field}")

    angles = [number(row, field) for row in rows]
    positions = []
    for angle in angles:
        if abs(angle) <= 1:
            positions.append(0)
        elif abs(angle) >= 0.95 * lock:
            positions.append(1 if angle > 0 else -1)
    if abs(angles[0]) > 1 or abs(angles[-1]) > 1 or [p for p, _ in groupby(positions)] != [0, 1, 0, -1, 0]:
        raise ValueError(f"Нет полного поворота в обе стороны с возвратом в центр в поле {field}")


def steering_summary(rows, drive):
    phases = [phase for phase, _ in groupby(row["phase"] for row in rows)]
    expected = [f"steer{i}" for i in range(1, 18)]
    if phases != expected and phases != ["hold", *expected]:
        raise ValueError("Нарушена последовательность фаз steer1–steer17")

    lock = number(rows[-1], "steerLock")
    if lock <= 0 or any(row["SpeedKMH"] > 2 for row in drive):
        raise ValueError("Неполный поворот руля или движение машины")
    check_steering(rows, "steer", lock)
    check_steering(drive, "Steer", lock)

    window = [row for row in rows if row["phase"] == "steer9" and 13 <= row["elapsed_s"] <= 13.5]
    if not window:
        raise ValueError("Нет отсчётов steer9 за 13–13,5 с")

    def axle_mean(field, axle):
        return median((number(row, field + "_" + axle + "L") + number(row, field + "_" + axle + "R")) / 2
                      for row in window)

    result = {"samples": len(window)}
    for axle, name in (("F", "Front"), ("R", "Rear")):
        result[name.lower()] = {
            "loadPerWheelN": round(axle_mean("load", axle), 2),
            "travelMm": round(1000 * axle_mean("travel", axle), 3),
            "hubHeightMm": round(1000 * axle_mean("hubHeight", axle), 3),
            "rideHeightMm": round(1000 * median(number(row, "ride" + name) for row in window), 3),
        }
    return result


def crossing(rows, threshold, direction):
    for a, b in zip(rows, rows[1:]):
        if (a["SpeedKMH"] - threshold) * direction < 0 <= (b["SpeedKMH"] - threshold) * direction:
            fraction = (threshold - a["SpeedKMH"]) / (b["SpeedKMH"] - a["SpeedKMH"])
            return a["elapsed_s"] + fraction * (b["elapsed_s"] - a["elapsed_s"])
    return None


def straight_seconds(rows, scenario):
    start = next((i for i, row in enumerate(rows) if row["Gas"] > 0.05), None)
    if start is None or rows[start]["SpeedKMH"] > 2:
        raise ValueError("Нет старта с места")
    brake = next((i for i in range(start + 1, len(rows)) if rows[i]["Brake"] > 0.9), None)
    if brake is None or rows[-1]["SpeedKMH"] > 1:
        raise ValueError("Нет торможения до остановки")

    up = crossing(rows[start:brake + 1], 100, 1)
    if up is None:
        raise ValueError("Нет разгона до 100 км/ч")
    result = {"0–100": up - rows[start]["elapsed_s"]}
    if scenario == "brake":
        braking = rows[brake:]
        hundred = crossing(braking, 100, -1)
        stopped = crossing(braking, 0.5, -1)
        if hundred is None or stopped is None or stopped <= hundred:
            raise ValueError("Нет полного торможения 100–0,5 км/ч")
        result["100–0,5"] = stopped - hundred
        return result

    release = next((i for i in range(start + 1, brake) if rows[i]["SpeedKMH"] >= 100
                    and rows[i]["Gear"] == 1 and rows[i]["Gas"] < 0.05), None)
    if release is None:
        raise ValueError("Нет перехода на нейтраль перед выбегом")
    neutral = rows[release:brake]
    if any(row["Gear"] != 1 or row["Gas"] >= 0.05 or row["Brake"] >= 0.05 for row in neutral):
        raise ValueError("Прерван выбег на нейтрали")

    hundred = crossing(neutral, 100, -1)
    eighty = crossing(neutral, 80, -1)
    if hundred is None or eighty is None or eighty <= hundred:
        raise ValueError("Нет полного выбега 100–80 км/ч")
    result["N 100–80"] = eighty - hundred
    fifty_five = crossing(neutral, 55, -1)
    if fifty_five is not None:
        result["N 80–55"] = fifty_five - eighty
        result["N 100–55"] = fifty_five - hundred
    return result


def summarize(directory, report):
    files = list(directory.glob("drive_*.csv"))
    if len(files) != 1:
        raise ValueError("В каталоге нужен один drive_*.csv")
    drive = read_csv(files[0], ("SpeedKMH", "Gas", "Brake", "Gear", "Clutch"))
    forces = read_csv(directory / "forces.csv", ("kmh",))
    car = drive[0].get("car")
    if not car or any(row.get("car") != car or row.get("track") != "ks_drag"
                      or row.get("layout") != "drag2000" for row in drive):
        raise ValueError("Нужна одна машина на ks_drag/drag2000")

    phases = {row.get("phase") for row in forces}
    scenario = "steering" if "steer9" in phases else "coast" if "coast" in phases else "brake"
    report.update(car=car, scenario=scenario, driveSamples=len(drive), forceSamples=len(forces))
    report["contacts"] = contacts(forces)
    report["physics"] = physics(forces)
    report["setup"] = setup(forces[-1])
    if report["contacts"] == "detected":
        raise ValueError("Обнаружен контакт, запись исключена")
    if scenario == "steering":
        report["steer9"] = steering_summary(forces, drive)
    else:
        if "accelerate" not in phases or forces[-1].get("phase") != "brake" or forces[-1]["kmh"] > 1:
            raise ValueError("Неполная запись прямого заезда в forces.csv")
        report["seconds"] = straight_seconds(drive, scenario)


def main():
    parser = argparse.ArgumentParser(description="Сводка сеансов ReferenceDrive")
    parser.add_argument("session", type=Path, nargs="+", help="Каталог с drive_*.csv и forces.csv")
    reports = []
    for index, directory in enumerate(parser.parse_args().session, 1):
        report = {"session": index}
        try:
            summarize(directory, report)
        except OSError as error:
            report["error"] = error.strerror
        except (ValueError, csv.Error) as error:
            report["error"] = str(error)
        reports.append(report)

    sys.stdout.reconfigure(encoding="utf-8")
    print(json.dumps(reports, ensure_ascii=False, indent=2, allow_nan=False))
    return int(any("error" in report for report in reports))


if __name__ == "__main__":
    sys.exit(main())
