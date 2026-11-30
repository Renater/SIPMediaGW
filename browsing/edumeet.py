#!/usr/bin/env python
import sys
import traceback
from browsing import Browsing
import time
import threading
from selenium.common.exceptions import NoSuchWindowException
from selenium.common.exceptions import InvalidSessionIdException


class EduMeet(Browsing):

    def loadPage(self):
        self.driver.get("https://{}/{}".format(
            self.room['config']['webrtc_domain'],
            self.room['roomName']
        ))

    def dualScreenLayout(self, checkInterval=1):

        super().dualScreenLayout()

        thread = getattr(self, "_unpinSlideThread", None)
        if thread and thread.is_alive():
            return

        def setPinState(pinned: bool):
            method = "unpinSlide" if pinned else "pinSlide"
            return self.driver.execute_async_script(f"""
                const callback = arguments[arguments.length - 1];
                if (meeting.{method}) {{
                    meeting.{method}().then(callback);
                }} else {{
                    callback({{ok: false, reason: 'no-method'}});
                }}
            """)

        def syncSlidePin():
            try:
                pinned = None
                while self.driver:
                    try:
                        # Read dualScreenOn; when OFF, also drop the orphaned
                        # force-style (opacity:0) that SlideStreamer.start()
                        # injected. The HEAD stop() does not remove it, and
                        # unlike visio our pinSlide() (separator-based) does
                        # not either — so without this the shared video would
                        # stay invisible after toggling dual-screen off.
                        dualScreenOn = self.driver.execute_script(
                            "var on = !!(window.meeting && window.meeting.dualScreenOn == true);"
                            "if (!on) {"
                            "  var s = document.getElementById('slide-streamer-force-style');"
                            "  if (s) s.remove();"
                            "}"
                            "return on;"
                        )
                        # Re-observe the separator every tick (self-healing:
                        # catches the app resetting it, or our earlier action
                        # that was a no-op).
                        pinned = self.driver.execute_script(
                            "if (window.meeting && window.meeting.slidePinState) "
                            "return window.meeting.slidePinState(); return null;"
                        )
                    except (NoSuchWindowException, InvalidSessionIdException):
                        break

                    # Desired separator state: dual-screen ON -> share small
                    # (pinned=False); dual-screen OFF -> share large
                    # (pinned=True). Act only while the observed state differs,
                    # then go silent. pinned=None means the separator is not
                    # present (no share / not in a meeting yet): nothing to do,
                    # no action, no log — the next tick acts as soon as the
                    # separator appears.
                    desired = not dualScreenOn
                    if pinned is not None and pinned != desired:
                        try:
                            result = setPinState(pinned=dualScreenOn)
                            ok = result.get('ok', False) if result else False
                            pinned = result.get('pinned') if result else None
                            print(f"Pin/unpin action. dualScreenOn={dualScreenOn}, ok={ok}, pinned={pinned}", flush=True)
                        except Exception as e:
                            print("Error in pin/unpin thread: {}".format(e), flush=True)
                    time.sleep(checkInterval)
            except Exception as e:
                print("Error in pin/unpin thread: {}".format(e), flush=True)
            finally:
                self._unpinSlideThread = None

        if not self.driver or not self.driver.execute_script("return !!(window.meeting && window.meeting.dualScreenOn);"):
            return

        self._unpinSlideThread = threading.Thread(target=syncSlidePin, daemon=True)
        self._unpinSlideThread.start()

    def unset(self):
        try:
            self.driver.execute_script(
                "if ( window.meeting ) { window.meeting.leave(); }"
            )
        except Exception as e:
            traceback.print_exc(file=sys.stdout)
            print("Meeting logout error: {}".format(e), flush=True)
