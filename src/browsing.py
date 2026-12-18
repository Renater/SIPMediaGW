#!/usr/bin/env python

import sys
import os
import traceback
import base64
import json
import time
import threading
import subprocess
import urllib.request
from selenium import webdriver
from selenium.common.exceptions import NoSuchWindowException, WebDriverException
import rtcstatsTrace

def streamModeEnabled(dualLayout, mirrorStream):
    """Stream mode gate: the panel mirror is streamed as the slide source
    (CDP capture + permanent MJPEG pull). PURE: both values are env
    strings; only "true" enables, and DUAL_SCREEN_LAYOUT is authoritative
    (MIRROR_STREAM alone does nothing)."""
    return dualLayout == "true" and mirrorStream == "true"

def mirrorRailConfig(room, config, dtmfB64):
    """PURE rail config for the 2nd screen (window.meeting.mirrorCfg.rail):
    the meeting info (name + SIP address) and the DTMF pad image. sip =
    '<pos>.<roomName>@<domain>' where pos is the 1-based position of the
    FIRST entry in config['webrtc_domains'] (dict order) whose domain
    matches the room's webrtc_domain; entries without a domain key and
    non-dict entries are skipped but still count in the position. No
    match, config None, or empty roomName/domain -> '<roomName>@<domain>'
    without prefix (never raises on missing keys)."""
    roomName = (room or {}).get('roomName', '')
    domain = ((room or {}).get('config') or {}).get('webrtc_domain') or ''
    position = None
    if domain:
        domains = (config or {}).get('webrtc_domains') or {}
        for pos, entry in enumerate(domains.values(), 1):
            if isinstance(entry, dict) and entry.get('domain') == domain:
                position = pos
                break
    sip = '{}.{}@{}'.format(position, roomName, domain) if position \
        else '{}@{}'.format(roomName, domain)
    return {'info': {'name': roomName, 'sip': sip},
            'dtmf': dtmfB64 or ''}

class Browsing:
    def __init__(self, width, height, config,
                 modName=None, room=None, name=None,
                 service=None, chromeOptions=None,
                 inputs=None, readPairingCode=None):
        self.url = ''
        self.room = room if room else {}
        self.name = name if name else ''
        self.width = width
        self.height = height
        self.config = config
        self.modName =  modName
        self.initScript = ''
        self.screenShared = False
        self.streamedSlide = False
        self.joined = False
        self.slidesShown = lambda: False
        self.userInputs = inputs
        self.readPairingCode = readPairingCode
        self.service = service
        self.chromeOptions = chromeOptions
        self.streamMode = streamModeEnabled(os.getenv("DUAL_SCREEN_LAYOUT"),
                                             os.getenv("MIRROR_STREAM"))
        # Stream mode: the IVR already established the permanent pull + floor
        # (logo on the 2nd screen), so the floor starts HELD. checkStreamedSlide
        # then follows the flux (dual screen on / share) to release it back to
        # mono when there is no content for the 2nd screen.
        self._streamFloorHeld = self.streamMode
        # Stream mode: the IVR established the bridge pull (logo on the
        # 2nd screen) before Browsing starts, so the slide source belief
        # starts at "bridge". _manageSlideSource edge-triggers it to
        # x11grab (the mirror's 3rd virtual X monitor) and back.
        self._slideSource = "bridge"
        self.mirrorStream = None
        if os.environ.get('AUDIO_ONLY') == "true":
            self.chromeOptions.add_argument('--headless=new')
            self.chromeOptions.add_argument('--use-fake-ui-for-media-stream')
        self.driver = None
        self.rtcstatsOn = False
        # Each value goes to the connector as a JavaScript string. A JSON string
        # is one, and it keeps quotes in names ("Salle d'honneur"). str() keeps
        # the strings the connectors expect: 'None', 'True', 'False'.
        connectorArgs = [self.room['config']['webrtc_domain'],
                         self.room['roomName'],
                         self.room['displayName'],
                         self.room['config']['lang'],
                         json.dumps(self.room['config']['ivr_prompts'], ensure_ascii=False),
                         self.room['roomToken'],
                         os.environ.get('AUDIO_ONLY'),
                         True if os.getenv("DUAL_SCREEN_LAYOUT") == "true"
                             and os.getenv("DUAL_SCREEN_BY_DEFAULT") == "true" else False]
        self.initScript = "window.meeting = new window.Browsing({})".format(
            ", ".join(json.dumps(str(value)) for value in connectorArgs))

    def loadJS(self, jsScript):
        cssPath = os.path.join(os.path.dirname(__file__),
                               "../browsing/assets/IVR/style.css")
        self.driver.execute_script(f"window.cssPath = 'file://{cssPath}';")
        with open(jsScript, "r", encoding="utf-8") as f:
            jsScript = f.read()
        self.driver.execute_script(jsScript)

    def loadImages(self, path, lang):
        with open(os.path.join(path, "icon.png"), "rb") as f:
            self.iconB64 = "data:image/png;base64," + base64.b64encode(f.read()).decode("utf-8")

        with open(os.path.join(path, f"dtmf_{lang}.png"), "rb") as f:
            self.dtmfB64 = "data:image/png;base64," + base64.b64encode(f.read()).decode("utf-8")

        icons_path = os.path.join(path, "IVR/images/menu-icons")
        icons = {}

        for filename in os.listdir(icons_path):
            if not filename.lower().endswith(".png"):
                continue

            key = os.path.splitext(filename)[0]
            file_path = os.path.join(icons_path, filename)

            with open(file_path, "rb") as f:
                icons[key] = (
                    "data:image/png;base64,"
                    + base64.b64encode(f.read()).decode("utf-8")
                )

        self.menuIcons = icons


    def loadPage(self):
        pass

    def join(self):
        self.loadJS(os.path.join(os.path.dirname(os.path.normpath(__file__)),
                                 '../browsing/assets/uihelper.js'))
        self.loadJS(os.path.join(os.path.dirname(os.path.normpath(__file__)),
                                 '../browsing/assets/slidestreamer.js'))
        self.loadJS(os.path.join(os.path.dirname(os.path.normpath(__file__)),
                                 '../browsing/assets/panelmirror.js'))
        self.loadJS(os.path.join(os.path.dirname(os.path.normpath(__file__)),
                                 '../browsing/assets/speakermirror.js'))
        self.loadJS(os.path.join(os.path.dirname(os.path.normpath(__file__)),
                                 '../browsing/assets/{}.js'.format(self.modName)))
        self.driver.execute_script(self.initScript)
        self.driver.execute_script("window.meeting.join();")

    def monitorSingleParticipant(self, thresholdSeconds=300, checkInterval=60):
        singleStartTime = None
        def checkLoop():
            nonlocal singleStartTime
            while self.driver.execute_script("return('getParticipantNum' in window.meeting)"):
                try:
                    participantNum = self.driver.execute_script("return window.meeting.getParticipantNum()")
                except Exception as e:
                    print(f"Error getting participant number: {e}", flush=True)
                    participantNum = None

                if participantNum  and participantNum <= 1:
                    if singleStartTime is None:
                        singleStartTime = time.time()
                    elif time.time() - singleStartTime >= thresholdSeconds:
                        print(f"Single participant detected for {thresholdSeconds} seconds.", flush=True)
                        subprocess.run(['echo "/quit" | netcat -q 1 127.0.0.1 5555'], shell=True)
                        break
                else:
                    singleStartTime = None

                time.sleep(checkInterval)

        thread = threading.Thread(target=checkLoop, daemon=True)
        thread.start()
        return thread

    def monitorLeftMeeting(self, checkInterval=60):
        # This runs once the meeting has been joined. A page without
        # window.meeting from then on is a page that navigated away, for
        # example a platform that reloads its page when the meeting ends: it
        # can no longer be driven, so the call ends. A script error is not
        # taken as a departure.
        def checkLoop():
            while True:
                try:
                    left = self.driver.execute_script(
                        "if (!window.meeting) return 'gone';"
                        "return ('hasLeft' in window.meeting) ? window.meeting.hasLeft() : null")
                except Exception:
                    return
                if left is None:
                    return
                if left:
                    if left == 'gone':
                        print("The meeting page has gone, hanging up.", flush=True)
                    else:
                        print("Gateway is no longer in the conference, hanging up.", flush=True)
                    subprocess.run(['echo "/hangup" | netcat -q 1 127.0.0.1 5555'], shell=True)
                    return
                time.sleep(checkInterval)
        thread = threading.Thread(target=checkLoop, daemon=True)
        thread.start()
        return thread
    def browse(self):
        pass

    def dualScreenLayout(self):
        pass

    def panelMirrorAction(self, state):
        """Pure decision for the mirror window, one call per manageLayout tick.

        The mirror window runs whenever dual screen is ON (a share no longer
        stops it — during a share the window shows the share content, not the
        chat/participants columns). It is stopped only when the master is off
        (key 6) or the window goes stale.
        """
        if not state.get("dualScreenOn"):
            return "stop" if state.get("mirrorOn") else "noop"
        if state.get("mirrorOn"):
            return "stop" if state.get("stale") else "noop"
        return "start"

    def streamFloorAction(self, state, floorHeld):
        """Pure decision for the stream-mode floor: the floor FOLLOWS KEY 6
        (dualScreenOn). Held while the dual screen is on — the 2nd screen then
        shows the mirror composite, which during a share displays the share
        content (rendered inside the mirror window and captured by the same
        x11grab) — and released the moment key 6 is off, so the layout returns
        to mono even if a share is active. screenShared is a CONTENT variant,
        not a floor
        gate: holding the floor on a share while key 6 is off would leave the
        2nd screen up with no content (the SlideStreamer is torn down), showing
        the logo. PURE; state carries dualScreenOn and floorHeld is the
        coordinator's current belief. Returns "request" | "release" | "noop"."""
        want = bool(state.get("dualScreenOn"))
        if want and not floorHeld:
            return "request"
        if not want and floorHeld:
            return "release"
        return "noop"

    def manageLayout(self):
        if os.getenv("DUAL_SCREEN_LAYOUT") == "true":
            #if self.dualScreenOn ==True and self.slideSelector == None:
            slideRes = os.getenv("VID_SIZE_SLIDE", "1280x720")
            # The canvas->JPEG->:8080-bridge capture is only consumed in
            # EXTRACT mode. In stream mode the 2nd screen is fed by the
            # x11grab of the mirror window, so the SlideStreamer runs with
            # capture off — but it still injects the force-style on the
            # main-doc share video (1920x1080, opacity 0), which drives the
            # share stream's decode resolution so the cross-realm mirror
            # <video> renders crisply.
            capture = not self.streamMode
            js = """
            if (window.meeting.dualScreenOn && !window.meeting.slideStreamer) {
                console.log('[INFO] Setting up dual screen layout...');
                try {
                    meeting.slideStreamer = new SlideStreamer({
                        selector: meeting.slideSelector,
                        capture: arguments[1]
                    });
                    meeting.slideStreamer.start(arguments[0]);
                } catch (error) {
                    console.error('[✗] Dual screen layout setup failed:', error);
                }
            }
            if (!window.meeting.dualScreenOn && window.meeting.slideStreamer) {
                console.log('[INFO] Tearing down dual screen layout...');
                try {
                    meeting.slideStreamer.stop();
                    meeting.slideStreamer = null;
                } catch (error) {
                    console.error('[✗] Dual screen layout teardown failed:', error);
                }
            }
            """
            self.driver.execute_script(js, slideRes, capture)
            self.dualScreenLayout()
            self.managePanelMirror()
        else: # single screen layout by default (nothing to do)
            return

    def managePanelMirror(self):
        # Adaptive dual screen: mirror the side panels (chat/participants)
        # as columns into a second tab and reflow the main screen; during a
        # share the mirror window shows the share content instead. The
        # mirror may run with no panel mounted (BY_DEFAULT arrival — empty
        # columns until keys 3/5 enable them); the decision is pure
        # (panelMirrorAction, unit-tested) and this method only reads the
        # state in-page and applies the action.
        try:
            state = self.driver.execute_script(
                "return meeting && { dualScreenOn: !!meeting.dualScreenOn, "
                "screenShared: meeting.screenShareState ? meeting.screenShareState() : false, "
                "streamedSlide: !!(meeting.slideStreamer && meeting.slideStreamer.currentVideo), "
                "mirrorOn: !!(meeting.panelMirror && ['running','stale'].indexOf(meeting.panelMirror.state()) >= 0), "
                "stale: !!(meeting.panelMirror && meeting.panelMirror.isStale()) }")
        except NoSuchWindowException:
            print("Chromium window closed", flush=True)
            self.driver = None
            return
        except WebDriverException as e:
            print(f"Error reading panel mirror state: {e}", flush=True)
            return
        action = self.panelMirrorAction(state or {})
        if action == "start":
            # The typeof guards keep non-Visio modules (no panelState /
            # startPanelMirror) at "noop" — the mirror is Visio-only today.
            try:
                self.driver.execute_script("if (typeof meeting.startPanelMirror === 'function') return meeting.startPanelMirror()")
            except NoSuchWindowException:
                print("Chromium window closed", flush=True)
                self.driver = None
                return
            except WebDriverException as e:
                print(f"Error starting panel mirror: {e}", flush=True)
        elif action == "stop":
            # setPanelExtraction(false) is belt-and-suspenders:
            # stopPanelMirror() already removes the style.
            try:
                self.driver.execute_script("if (meeting.panelMirror) { meeting.stopPanelMirror(); meeting.setPanelExtraction(false); }")
            except NoSuchWindowException:
                print("Chromium window closed", flush=True)
                self.driver = None
                return
            except WebDriverException as e:
                print(f"Error stopping panel mirror: {e}", flush=True)
        # Per-tick share pump: while a share is active the mirror window
        # shows the share content — visio.js reads the main document's
        # share video and assigns its srcObject cross-realm onto the
        # mirror's #share-video (and hides it again when the share ends).
        # The typeof guard keeps non-Visio modules (no _syncShareVideo)
        # unaffected.
        try:
            self.driver.execute_script(
                "if (meeting && typeof meeting._syncShareVideo === 'function') "
                "meeting._syncShareVideo()")
        except NoSuchWindowException:
            print("Chromium window closed", flush=True)
            self.driver = None
            return
        except WebDriverException as e:
            print(f"Error syncing share video: {e}", flush=True)

    def checkStreamedSlide(self):
        if not self.driver:
            return
        if self.streamMode:
            # The pull is permanent (established in the IVR); the floor
            # follows the flux (dual screen on / share).
            self._manageStreamFloor()
            self._manageSlideSource()
            return
        try:
            streamedSlide = self.driver.execute_script("if(meeting.slideStreamer){" \
                                                                "return meeting.slideStreamer.currentVideo !== null;" \
                                                            "}" \
                                                            "else{" \
                                                                "return false;" \
                                                            "}")
        except NoSuchWindowException:
            print("Chromium window closed", flush=True)
            self.driver = None
            return
        except WebDriverException as e:
            print(f"Error checking streamed slide status: {e}", flush=True)
            return

        if streamedSlide == True and self.streamedSlide == False and self.screenShared == False:
            slideRes = os.getenv("VID_SIZE_SLIDE", "1280x720")
            slideSrcCommand  = 'echo "/slidesrc avformat,http://0.0.0.0:8080,{},5,1000000" | netcat -q 1 127.0.0.1 5555'.format(slideRes)
            subprocess.run([slideSrcCommand], shell=True)
            subprocess.run(['echo "/floorreq" | netcat -q 1 127.0.0.1 5555'], shell=True)
            self.streamedSlide = True
        elif (streamedSlide == False or self.screenShared == True) and self.streamedSlide == True:
            subprocess.run(['echo "/floorrel" | netcat -q 1 127.0.0.1 5555'], shell=True)
            subprocess.run(['echo "/slidesrc fakevideo,nil,2x2,1,1000" | netcat -q 1 127.0.0.1 5555'], shell=True)
            self.streamedSlide = False

    def _manageStreamFloor(self):
        """Stream mode: make the floor follow key 6. The slide source is the
        PERMANENT avformat pull established in the IVR, so we never churn it —
        we only request/release the BFCP floor. Key 6 on -> floor held (the 2nd
        screen shows the composite, or the share while it is active); key 6 off
        -> floor released (the layout returns to mono even if a share is active)."""
        try:
            state = self.driver.execute_script(
                "return meeting && { dualScreenOn: !!meeting.dualScreenOn }")
        except NoSuchWindowException:
            print("Chromium window closed", flush=True)
            self.driver = None
            return
        except WebDriverException as e:
            print(f"Error reading stream floor state: {e}", flush=True)
            return
        action = self.streamFloorAction(state or {}, self._streamFloorHeld)
        if action == "request":
            subprocess.run(['echo "/floorreq" | netcat -q 1 127.0.0.1 5555'], shell=True)
            self._streamFloorHeld = True
        elif action == "release":
            subprocess.run(['echo "/floorrel" | netcat -q 1 127.0.0.1 5555'], shell=True)
            self._streamFloorHeld = False

    def _manageSlideSource(self):
        """Stream mode: make the slide source follow the mirror. While the
        panel mirror is live (and not stale) the slide source is the x11grab of
        the 3rd virtual X monitor where the mirror window sits — including
        during a share, since the share content is shown in the mirror window
        and the x11grab captures it; otherwise it is the bridge logo MJPEG pull
        established in the IVR. The decision is pure
        (slideSourceAction, unit-tested) and this method only reads the state
        in-page and applies the action edge-triggered — the netcat /slidesrc
        is sent only on a change, never churned on a noop."""
        try:
            state = self.driver.execute_script(
                "return meeting && { mirrorOn: !!(meeting.panelMirror && ['running','stale'].indexOf(meeting.panelMirror.state()) >= 0), "
                "stale: !!(meeting.panelMirror && meeting.panelMirror.isStale()), "
                "screenShared: meeting.screenShareState ? meeting.screenShareState() : false, "
                "streamedSlide: !!(meeting.slideStreamer && meeting.slideStreamer.currentVideo) }")
        except NoSuchWindowException:
            print("Chromium window closed", flush=True)
            self.driver = None
            return
        except WebDriverException as e:
            print(f"Error reading slide source state: {e}", flush=True)
            return
        action = slideSourceAction(state or {}, self._slideSource)
        if action == "noop":
            return
        from mirrorStream import (parseVidSize, parseIntEnv, evenSize,
                                  slidePullCommand, x11grabPullCommand)
        w, h = evenSize(*parseVidSize(os.getenv("VID_SIZE_SLIDE")))
        aw, _ = parseVidSize(os.getenv("VID_SIZE_APP"))
        fps = parseIntEnv("MJPEG_FPS", 25)
        if action == "x11grab":
            command = x11grabPullCommand(os.getenv("DISPLAY_WEB", ":99"),
                                         2 * aw, "%dx%d" % (w, h), fps)
        else:
            command = slidePullCommand(True, "%dx%d" % (w, h), fps)
        subprocess.run(['echo "{}" | netcat -q 1 127.0.0.1 5555'.format(command)],
                       shell=True)
        self._slideSource = action

    def interact(self):
        try:
            inKey = self.userInputs.get(True, 0.02)
            if inKey == 's':
                self.screenShared = True
            if inKey == 'q':
                self.screenShared = False
        except Exception as e:
            return
        try:
            self.driver.execute_script("""
                const key = arguments[0];
                try {
                    if (window.menu) {
                        window.menu.interact(key);
                    } else if (window.meeting && typeof window.meeting.interact === 'function') {
                        // Before the menu appears
                        window.meeting.interact(key);
                    }
                } catch (e) {
                    console.warn('[WARN] interact error, key:', key, e);
                }
            """, inKey)
        except Exception as e:
            print(f"interact error: {e}", flush=True)

    def unset(self):
        pass

    def _mainCdpTargetId(self):
        """The CDP target id of the main (driver) window, read right after
        the driver is created, when it is the only about:blank page target
        (the mirror window does not exist yet). The keeper must never park
        the main window — it parks the mirror (a separate window) only.
        None when it cannot be determined (the keeper then has no
        exclusion and relies on the mirror not existing yet)."""
        from mirrorStream import parseIntEnv
        port = parseIntEnv("MIRROR_CDP_PORT", 9333)
        try:
            with urllib.request.urlopen(
                    "http://127.0.0.1:%d/json" % port, timeout=2) as resp:
                targets = json.loads(resp.read().decode("utf-8"))
        except Exception:
            return None
        pages = [t for t in targets if isinstance(t, dict)
                 and t.get("type") == "page"
                 and t.get("url") in ("about:blank", "about:blank#blocked")]
        return pages[0].get("id") if len(pages) == 1 else None

    def run(self):
        try:
            # Before Chrome starts: the trace must wrap WebRTC before the meeting scripts run.
            self.rtcstatsOn = rtcstatsTrace.prepare(self.chromeOptions,
                                                    os.getenv('GW_NAME', ''),
                                                    self.room.get('roomName', ''),
                                                    self.modName)
            self.driver = webdriver.Remote(
                command_executor="http://127.0.0.1:9515",
                options=self.chromeOptions
            )
            if self.streamMode:
                from mirrorStream import (MirrorStream, parseVidSize,
                                          parseIntEnv)
                w, h = parseVidSize(os.getenv("VID_SIZE_SLIDE"))
                left = 2 * parseVidSize(os.getenv("VID_SIZE_APP"))[0]
                self.mirrorStream = MirrorStream(
                    cdpPort=parseIntEnv("MIRROR_CDP_PORT", 9333),
                    width=w, height=h, left=left,
                    mainTargetId=self._mainCdpTargetId())
                self.mirrorStream.start()
            self.loadPage()
            self.join()
            while True:
                joined = self.driver.execute_script("return window.meeting.joined")
                if joined:
                    break
                self.interact()
            self.joined = True
            if self.slidesShown():
                self.userInputs.put('s')
            self.monitorLeftMeeting()
            if os.getenv("ENDING_TIMEOUT"):
                self.monitorSingleParticipant(int(os.getenv("ENDING_TIMEOUT")), checkInterval=60)

            self.loadImages(os.path.join(os.path.dirname(os.path.normpath(__file__)),'../browsing/assets/'),
                            self.config['lang'])

            menuScript = "menu=new Menu({}, {}); \
                          menu.img['icon'] = '{}'; \
                          menu.img['dtmf'] = '{}'; \
                          menu.img['icons'] = {}; \
                          menu.show();".format(
                            json.dumps(self.room['config']['menus'][self.modName]),
                            json.dumps(self.room['config']['lang']),
                            self.iconB64, self.dtmfB64, json.dumps(self.menuIcons))
            self.loadJS(os.path.join(os.path.dirname(os.path.normpath(__file__)),'../browsing/assets/IVR/menu.js'))
            self.driver.execute_script(menuScript)
            self.readPairingCode(self.driver)

            if os.getenv("DUAL_SCREEN_LAYOUT") == "true":
                # 2nd-screen rail: hand the meeting its identity (name +
                # SIP address) and DTMF pad image at join; visio.js reads
                # window.meeting.mirrorCfg. parseVidSize is only in scope
                # when stream mode imported it above, so the size/fill
                # part stays behind the same flag. The dict is passed
                # directly — Selenium JSON-serializes arguments.
                railCfg = {'rail': mirrorRailConfig(self.room, self.config,
                                                    self.dtmfB64)}
                if self.streamMode:
                    w, h = parseVidSize(os.getenv("VID_SIZE_SLIDE"))
                    railCfg['width'], railCfg['height'], railCfg['fill'] = w, h, True
                self.driver.execute_script(
                    "if (window.meeting) window.meeting.mirrorCfg = arguments[0];",
                    railCfg)

            while self.room:
                self.checkStreamedSlide()
                self.manageLayout()
                self.interact()
                self.readPairingCode(self.driver)
        except Exception as e:
            print("Error while browsing: {}".format(e), flush=True)

    def stop(self):
        try:
            if self.streamMode:
                # The pull was permanent (floorreq in the IVR); the floor
                # follows the flux — release it with the meeting.
                subprocess.run(['echo "/floorrel" | netcat -q 1 127.0.0.1 5555'], shell=True)
                self._streamFloorHeld = False
            if self.mirrorStream:
                self.mirrorStream.stop()
            self.room={}
            self.name=''
            if self.driver:
                try:
                    if self.driver.execute_script("return window.meeting"):
                        self.unset()
                except:
                    pass
                if self.rtcstatsOn:
                    rtcstatsTrace.close(self.driver)
                    self.rtcstatsOn = False
                self.driver.close()
                self.driver.quit()
                self.driver = []
                print("Browsing stopped", flush=True)
        except Exception as e:
            traceback.print_exc(file=sys.stdout)


def slideSourceAction(state, currentSource):
    """Pure decision for the stream-mode slide source: the source FOLLOWS THE
    MIRROR. It is the x11grab of the 3rd virtual X monitor (where the mirror
    window sits) while the panel mirror is live — mirrorOn, not stale —
    regardless of whether a share is active (the share content is shown IN the
    mirror window, so the x11grab captures it); otherwise it is the bridge logo
    MJPEG pull. Missing state (an empty dict, e.g. the driver is gone) reads as
    no mirror -> bridge. Edge triggered: "x11grab" / "bridge" only when
    currentSource differs from the wanted source, "noop" when it matches. PURE.
    """
    want = bool(state.get("mirrorOn")) and not state.get("stale")
    if want and currentSource != "x11grab":
        return "x11grab"
    if not want and currentSource != "bridge":
        return "bridge"
    return "noop"
