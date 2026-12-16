"""mirrorStream.py — CDP window keeper for the speaker mirror.

Parks the hidden second browser window (the mirror tab) on the 3rd virtual
X monitor so the baresip x11grab slide source can capture clean mirror
content. A daemon thread, over Chrome DevTools Protocol, measures the
window's real content viewport (Chrome's own tabstrip+toolbar vary per
launch) and offsets the window so its CONTENT AREA lands exactly at
(left, 0) sized width x height — the chrome rides off-screen above the
monitor top. There is NO image capture here: the x11grab in the slide
source does the capturing.

Importable without a browser: everything is lazy/threaded.
"""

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
    """Floor both dimensions to the nearest even integer: the x11grab
    capture must be even on both axes for the H264 yuv420p encoder
    (libx264 rejects odd dimensions). Flooring never exceeds the
    configured size. PURE."""
    return (width - (width % 2), height - (height % 2))


def slidePullCommand(streamMode, res, fps):
    """The netcat payload that pulls the local MJPEG bridge into the room
    as the slide source, e.g. the exact string sent to port 5555:
    "/slidesrc avformat,http://0.0.0.0:8080,{res},{fps},1000000".
    No echo/netcat wrapper. Else (stream mode off) None. PURE."""
    if not streamMode:
        return None
    return "/slidesrc avformat,http://0.0.0.0:8080,{},{},1000000".format(res, fps)


def x11grabPullCommand(display, left, res, fps, bitrate=1000000):
    """The netcat payload that pulls an X11 grab of the mirror's 3rd virtual
    monitor into the room as the slide source, e.g. the exact string sent to
    port 5555: "/slidesrc avformat,x11grab,{display}.0+{left},0,{res},{fps},{bitrate}".
    Unlike slidePullCommand, the device field itself carries a comma (the
    x11grab geometry offset, e.g. ":99.0+2560,0"); the fork parser
    (v3.15.0_patchv7) handles this by anchoring on the trailing WxH,fps,bitrate
    tail. No echo/netcat wrapper. PURE."""
    return "/slidesrc avformat,x11grab,{}.0+{},0,{},{},{}".format(
        display, left, res, fps, bitrate)


class MirrorStream:
    """Daemon-threaded CDP window keeper.

    Parks the mirror window on the 3rd virtual X monitor (the x11grab slide
    source grabs that monitor) via a geometry offset: place the window at
    (left, 0) sized width x height, let Chrome's own chrome settle, measure
    the real content viewport, then re-place the window offset by the chrome
    so the CONTENT AREA lands exactly at (left, 0) width x height. No
    capture.

    Per iteration:
      1. pick the mirror target from GET http://127.0.0.1:{cdpPort}/json
      2. no target -> close the CDP ws, wait 0.5 s
      3. target id changed (or no CDP ws) -> reconnect, reset the
         settled-window flag
      4. window not yet settled for this target -> park it on the 3rd
         monitor via the geometry offset (once per target)
      5. wait 1.0 s (via the stop event, so stop() is prompt)

    The loop never dies: every step is try/except with a short wait, and
    a browser-down gap (IVR -> meeting restart) is survived by
    re-querying /json and re-attaching to the new target (re-settling it).
    """

    def __init__(self, cdpPort, width, height, left, settleWait=1.0,
                 mainTargetId=None):
        self.cdpPort = cdpPort
        # Floor to even: the x11grab capture must be even on both axes for
        # the H264 yuv420p encoder (libx264 rejects odd dimensions).
        self.width, self.height = evenSize(width, height)
        self.left = left
        self.settleWait = settleWait
        # The main (driver) window is also about:blank right after the
        # driver is created (before loadPage navigates it). The keeper must
        # never park it — only the mirror (a separate window). mainTargetId
        # is the main window's CDP target id, excluded from picking.
        self.mainTargetId = mainTargetId
        self._stop = threading.Event()
        self._thread = None
        self._cdp = None
        self._cdpTargetId = None
        self._cdpMid = [0]
        self._windowSettled = False

    def start(self):
        self._stop.clear()
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()
        print("mirrorStream: started (cdp port %s, %dx%d at %d,0)"
              % (self.cdpPort, self.width, self.height, self.left), flush=True)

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
                self._stop.wait(1.0)
        finally:
            self._closeCdp()

    def _pickTarget(self):
        try:
            with urllib.request.urlopen(
                    "http://127.0.0.1:%d/json" % self.cdpPort, timeout=2) as resp:
                targets = json.loads(resp.read().decode("utf-8"))
        except Exception:
            return None
        for t in targets or []:
            if isinstance(t, dict) and t.get("type") == "page" \
                    and t.get("url") in MIRROR_URLS \
                    and t.get("id") != self.mainTargetId:
                return t
        return None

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

    def _measureViewport(self):
        """The real content viewport (innerWidth, innerHeight) via CDP
        Runtime.evaluate. Returns (0, 0) if the value is missing/empty."""
        result = self._cdpCall("Runtime.evaluate", {
            "expression": "JSON.stringify([innerWidth, innerHeight])"})
        value = result.get("result", {}).get("value")
        if not value:
            return (0, 0)
        try:
            vw, vh = json.loads(value)
        except (ValueError, TypeError):
            return (0, 0)
        return (vw, vh)

    def _settleWindow(self, target):
        """Park the mirror window on the 3rd monitor via the geometry
        offset: place at (left, 0) sized width x height, let Chrome's own
        chrome settle, measure the real content viewport, then re-place
        offset by the chrome so the CONTENT AREA lands exactly at
        (left, 0) width x height (the chrome rides off-screen above the
        monitor top). The chrome height varies between launches, so it is
        measured at runtime, never hardcoded."""
        windowId = self._cdpCall(
            "Browser.getWindowForTarget", {"targetId": target.get("id")}
        ).get("windowId")
        # 1. place the window at (left, 0) sized width x height.
        self._cdpCall("Browser.setWindowBounds", {
            "windowId": windowId,
            "bounds": {"left": self.left, "top": 0,
                       "width": self.width, "height": self.height,
                       "windowState": "normal"},
        })
        # 2. let the window map + Chrome's own chrome settle.
        self._stop.wait(self.settleWait)
        # 3. measure the real content viewport (retry a too-early read).
        vw = vh = 0
        for _ in range(3):
            vw, vh = self._measureViewport()
            if vw > 0 and vh > 0:
                break
            self._stop.wait(0.5)
        if vw <= 0 or vh <= 0:
            raise RuntimeError("could not measure mirror viewport")
        # 4. chrome = the window frame minus the content viewport.
        chromeRight = self.width - vw
        chromeTop = self.height - vh
        # 5. re-place so the CONTENT AREA lands exactly at (left, 0)
        #    width x height; the chrome rides off-screen above the top.
        if chromeRight or chromeTop:
            self._cdpCall("Browser.setWindowBounds", {
                "windowId": windowId,
                "bounds": {"left": self.left, "top": -chromeTop,
                           "width": self.width + chromeRight,
                           "height": self.height + chromeTop,
                           "windowState": "normal"},
            })
        self._windowSettled = True
        print("mirrorStream: mirror window parked at %d,0 (%dx%d content)"
              % (self.left, self.width, self.height), flush=True)
