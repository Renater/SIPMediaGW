"""mirrorStream.py — CDP capture loop for the speaker mirror.

Streams the hidden second browser window (the mirror tab) into the local
MJPEG bridge. Capture is HYBRID: the JS canvas path (speakermirror.js)
owns state "full"; this module owns everything else. A daemon thread,
over Chrome DevTools Protocol, (a) moves the mirror tab's window
off-screen at a fixed size, and (b) on states other than "full"
("small" / "off" / not-yet-a-meeting) captures the viewport as JPEG and
pushes it as a binary frame on the local bridge WebSocket.

Importable without a browser: everything is lazy/threaded.
"""

import base64
import json
import os
import re
import threading
import urllib.request

import websocket

MIRROR_URLS = ("about:blank", "about:blank#blocked")


def parseIntEnv(name, default):
    """int() of the env var name with a fallback: unset/empty -> default;
    non-numeric -> default + a printed warning (a typo in a hand-owned
    .env must degrade, never crash the caller)."""
    value = os.getenv(name)
    if value is None or not value.strip():
        return default
    try:
        return int(value)
    except ValueError:
        print("WARNING: %s=%r is not an integer, using default %d"
              % (name, value, default), flush=True)
        return default


def pickMirrorTarget(targets):
    """The mirror tab's CDP target: the first page whose url is one of
    MIRROR_URLS, else None. PURE."""
    for t in targets or []:
        if isinstance(t, dict) and t.get("type") == "page" \
                and t.get("url") in MIRROR_URLS:
            return t
    return None


def frameGate(state):
    """Should the CDP path send a frame for this speaker-mirror state?
    The CDP loop sends on "small"/"off"/unknown (incl. None — not yet a
    meeting); the JS canvas path owns "full". PURE."""
    return state != "full"


def parseVidSize(value, default=(1280, 720)):
    """Parse a "WIDTHxHEIGHT" string into a (width, height) tuple.
    None/empty/unparseable -> default. PURE."""
    if not value:
        return default
    m = re.match(r"^\s*(\d+)\s*[xX]\s*(\d+)\s*$", str(value))
    if not m:
        return default
    return (int(m.group(1)), int(m.group(2)))


def evenSize(width, height):
    """Floor both dimensions to the nearest even integer: the H264 yuv420p
    encoder (libx264) hard-rejects odd dimensions ("height not divisible by
    2"), so the captured frame must be even on both axes. Flooring never
    exceeds the configured size. PURE."""
    return (width - (width % 2), height - (height % 2))


def slidePullCommand(streamMode, res, fps):
    """The netcat payload that pulls the local MJPEG bridge into the room
    as the slide source, e.g. the exact string sent to port 5555:
    "/slidesrc avformat,http://0.0.0.0:8080,{res},{fps},1000000".
    No echo/netcat wrapper. Else (stream mode off) None. PURE."""
    if not streamMode:
        return None
    return "/slidesrc avformat,http://0.0.0.0:8080,{},{},1000000".format(res, fps)


class MirrorStream:
    """Daemon-threaded CDP capture loop.

    Per iteration:
      1. pick the mirror target from GET http://127.0.0.1:{cdpPort}/json
      2. no target -> close the CDP ws + the frame ws, wait 0.5 s
      3. target id changed (or no CDP ws) -> reconnect, reset the
         settled-window flag
      4. window not yet settled for this target -> move it off-screen
         at the fixed size (once per target)
      5. when frameGate(stateGet()): capture the viewport as JPEG and
         push it as a binary frame on the frame ws (reconnect lazily;
         a send failure is logged, not fatal)
      6. wait 1.0 / fps (via the stop event, so stop() is prompt)

    The loop never dies: every step is try/except with a short wait, and
    a browser-down gap (IVR -> meeting restart) is survived by
    re-querying /json and re-attaching to the new target.
    """

    def __init__(self, cdpPort, wsUrl, width, height, stateGet,
                 fps=5, jpegQuality=90):
        self.cdpPort = cdpPort
        self.wsUrl = wsUrl
        # Floor to even: the captured frame must be even on both axes for
        # the H264 yuv420p encoder (libx264 rejects odd dimensions). A
        # mis-sized capture (e.g. the chrome-shrunk viewport) must never
        # reach the floor encoder.
        self.width, self.height = evenSize(width, height)
        self.stateGet = stateGet
        self.fps = fps
        self.jpegQuality = jpegQuality
        self._stop = threading.Event()
        self._thread = None
        self._cdp = None
        self._cdpTargetId = None
        self._cdpMid = [0]
        self._windowSettled = False
        self._frameWs = None

    def start(self):
        self._stop.clear()
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()
        print("mirrorStream: started (cdp port %s, %dx%d, fps %s)"
              % (self.cdpPort, self.width, self.height, self.fps), flush=True)

    def stop(self):
        self._stop.set()
        if self._thread is not None:
            self._thread.join(3)
            self._thread = None

    # --- the loop ----------------------------------------------------------

    def _run(self):
        try:
            while not self._stop.is_set():
                target = self._pickTarget()
                if target is None:
                    self._closeCdp()
                    self._closeFrameWs()
                    self._stop.wait(0.5)
                    continue
                if self._cdp is None or target.get("id") != self._cdpTargetId:
                    self._closeCdp()
                    if not self._connectCdp(target):
                        self._stop.wait(0.5)
                        continue
                    self._windowSettled = False
                if not self._windowSettled:
                    try:
                        self._settleWindow(target)
                    except Exception as e:
                        print("mirrorStream: window settle failed: %s" % e, flush=True)
                        self._closeCdp()
                        self._stop.wait(0.2)
                        continue
                try:
                    if frameGate(self.stateGet()):
                        self._captureAndSend()
                except Exception as e:
                    print("mirrorStream: capture failed: %s" % e, flush=True)
                    self._closeCdp()
                    self._closeFrameWs()
                self._stop.wait(1.0 / self.fps)
        finally:
            self._closeCdp()
            self._closeFrameWs()

    def _pickTarget(self):
        try:
            with urllib.request.urlopen(
                    "http://127.0.0.1:%d/json" % self.cdpPort, timeout=2) as resp:
                targets = json.loads(resp.read().decode("utf-8"))
        except Exception:
            return None
        return pickMirrorTarget(targets)

    def _connectCdp(self, target):
        url = target.get("webSocketDebuggerUrl")
        if not url:
            return False
        try:
            self._cdp = websocket.create_connection(
                url, timeout=10, suppress_origin=True)
            self._cdpTargetId = target.get("id")
            return True
        except Exception as e:
            print("mirrorStream: CDP connect failed: %s" % e, flush=True)
            return False

    def _closeCdp(self):
        if self._cdp is not None:
            try:
                self._cdp.close()
            except Exception:
                pass
            self._cdp = None
            self._cdpTargetId = None

    def _cdpCall(self, method, params):
        self._cdpMid[0] += 1
        mid = self._cdpMid[0]
        self._cdp.send(json.dumps(
            {"id": mid, "method": method, "params": params}))
        while True:
            m = json.loads(self._cdp.recv())
            if m.get("id") == mid:
                if "error" in m:
                    raise RuntimeError(json.dumps(m["error"]))
                return m.get("result", {})

    def _settleWindow(self, target):
        windowId = self._cdpCall(
            "Browser.getWindowForTarget", {"targetId": target.get("id")}
        ).get("windowId")
        self._cdpCall("Browser.setWindowBounds", {
            "windowId": windowId,
            "bounds": {"left": -5000, "top": 0,
                       "width": self.width, "height": self.height,
                       "windowState": "normal"},
        })
        # Pin the layout viewport to exactly width x height. The window
        # frame includes browser chrome (~35px title bar), so a plain
        # captureScreenshot would grab the smaller viewport (e.g. 1280x685,
        # an odd height libx264 yuv420p rejects). The override forces the
        # page to lay out at the target size regardless of the window frame.
        self._cdpCall("Emulation.setDeviceMetricsOverride", {
            "width": self.width, "height": self.height,
            "deviceScaleFactor": 1, "mobile": False,
        })
        self._windowSettled = True
        print("mirrorStream: mirror window parked off-screen at %dx%d"
              % (self.width, self.height), flush=True)

    def _captureAndSend(self):
        # Clip to the exact (even) target size: with the device-metrics
        # override the layout viewport is width x height, and the clip
        # guarantees the capture is exactly that — never the smaller
        # chrome-shrunk window viewport (which produced the odd-height
        # 1280x685 frame libx264 rejected). captureBeyondViewport renders
        # the full clip region even when the off-screen window is too small
        # to show it (headed mode: the window frame is only ~685px of the
        # 720px layout).
        result = self._cdpCall("Page.captureScreenshot",
                               {"format": "jpeg", "quality": self.jpegQuality,
                                "captureBeyondViewport": True,
                                "clip": {"x": 0, "y": 0,
                                         "width": self.width,
                                         "height": self.height,
                                         "scale": 1}})
        data = result.get("data")
        if data:
            self._sendFrame(base64.b64decode(data))

    def _sendFrame(self, frame):
        if self._frameWs is None:
            try:
                self._frameWs = websocket.create_connection(
                    self.wsUrl, timeout=5, suppress_origin=True)
            except Exception as e:
                # A connect failure is logged, not fatal: the next capture
                # reconnects lazily. The CDP connection is still healthy —
                # it is not torn down.
                print("mirrorStream: frame connect failed: %s" % e, flush=True)
                self._closeFrameWs()
                return
        try:
            self._frameWs.send_binary(frame)
        except Exception as e:
            # A send failure is logged, not fatal: drop the (dead) frame ws
            # so the next capture reconnects lazily. The CDP connection is
            # still healthy — it is not torn down.
            print("mirrorStream: frame send failed: %s" % e, flush=True)
            self._closeFrameWs()

    def _closeFrameWs(self):
        if self._frameWs is not None:
            try:
                self._frameWs.close()
            except Exception:
                pass
            self._frameWs = None
