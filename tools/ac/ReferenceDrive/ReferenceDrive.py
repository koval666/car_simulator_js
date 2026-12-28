import csv
from datetime import datetime
import math
import os

import ac
import acsys


OUTPUT = os.environ.get("REFERENCE_DRIVE_DIRECTORY")
DIRECTORY = OUTPUT or os.path.join(os.path.expanduser("~"), "ReferenceDrive")
SCALARS = (
    "SpeedKMH", "Gas", "Brake", "Clutch", "Steer", "RPM", "Gear",
    "LapCount", "LapTime", "NormalizedSplinePosition",
)
VECTORS = ("AccG", "LocalVelocity", "LocalAngularVelocity", "WorldPosition")
WHEEL_STATES = (
    "WheelAngularSpeed", "TyreLoadedRadius", "DynamicPressure", "SuspensionTravel",
    "Load", "SlipRatio", "SlipAngle", "NdSlip", "CamberDeg", "ToeInDeg",
    "CurrentTyresCoreTemp",
)
CHANNELS = (
    [(name, ("",)) for name in SCALARS]
    + [(name, ("_x", "_y", "_z")) for name in VECTORS]
    + [(name, ("_FL", "_FR", "_RL", "_RR")) for name in WHEEL_STATES]
)
HEADER = ["elapsed_s", "dt_s", "car", "track", "layout"] + [
    name + suffix for name, suffixes in CHANNELS for suffix in suffixes
]
STATES = [(getattr(acsys.CS, name, None), len(suffixes)) for name, suffixes in CHANNELS]


def read_identifier(name):
    try:
        return getattr(ac, name)(0)
    except Exception:
        return None


def read_state(state, width):
    if state is not None:
        try:
            value = ac.getCarState(0, state)
            values = (value,) if width == 1 else value
            if len(values) == width:
                return [v if isinstance(v, (int, float)) and math.isfinite(v) else None
                        for v in values]
        except Exception:
            pass
    return [None] * width


class Recording:
    def __init__(self):
        self.elapsed = 0.0
        self.last_flush = 0.0
        self.rows = 0
        self.identifiers = [read_identifier(name) for name in
                            ("getCarName", "getTrackName", "getTrackConfiguration")]
        os.makedirs(DIRECTORY, exist_ok=True)
        self.filename = datetime.now().strftime("drive_%Y%m%d_%H%M%S_%f.csv")
        self.file = open(os.path.join(DIRECTORY, self.filename), "x", newline="", encoding="utf-8")
        try:
            self.writer = csv.writer(self.file)
            self.writer.writerow(HEADER)
            self.file.flush()
        except Exception:
            self.file.close()
            raise

    def append(self, dt):
        self.elapsed += dt
        row = [self.elapsed, dt] + self.identifiers
        for state, width in STATES:
            row.extend(read_state(state, width))
        self.writer.writerow(row)
        self.rows += 1
        if self.elapsed - self.last_flush >= 1.0:
            self.file.flush()
            self.last_flush = self.elapsed

    def summary(self):
        return "{:.1f} s   {} rows".format(self.elapsed, self.rows)


recording = None
button = None
status = None
filename_label = None


def acMain(ac_version):
    global button, status, filename_label
    window = ac.newApp("ReferenceDrive")
    ac.setSize(window, 440, 125)
    button = ac.addButton(window, "Start")
    ac.setPosition(button, 10, 35)
    ac.setSize(button, 85, 30)
    ac.addOnClickedListener(button, toggle_recording)
    status = ac.addLabel(window, "Ready")
    ac.setPosition(status, 105, 40)
    directory_label = ac.addLabel(window, DIRECTORY)
    ac.setPosition(directory_label, 10, 72)
    filename_label = ac.addLabel(window, "")
    ac.setPosition(filename_label, 10, 95)
    if OUTPUT:
        toggle_recording()
    return "ReferenceDrive"


def toggle_recording(*args):
    global recording
    if recording is not None:
        stop_recording()
        return

    ac.setText(filename_label, "")
    try:
        recording = Recording()
    except Exception as error:
        ac.setText(status, "Cannot start - see log")
        ac.log("ReferenceDrive: {}".format(error))
        return

    ac.setText(filename_label, recording.filename)
    ac.setText(button, "Stop")
    ac.setText(status, "Recording")


def stop_recording(error=None):
    global recording
    finished = recording
    recording = None
    try:
        finished.file.close()
    except OSError as close_error:
        error = close_error

    ac.setText(button, "Start")
    if error is None:
        ac.setText(status, "Saved   " + finished.summary())
    else:
        ac.setText(status, "Write failed - see log")
        ac.log("ReferenceDrive: {}".format(error))


def acUpdate(dt):
    if recording is None or dt <= 0 or not math.isfinite(dt):
        return

    previous_flush = recording.last_flush
    try:
        recording.append(dt)
    except Exception as error:
        stop_recording(error)
        return

    if recording.last_flush != previous_flush:
        ac.setText(status, "Recording   " + recording.summary())


def acShutdown():
    if recording is not None:
        stop_recording()
