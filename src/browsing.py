#!/usr/bin/env python

import sys
import os
import traceback
import base64
import json
import time
import threading
import subprocess
from selenium import webdriver
from selenium.common.exceptions import NoSuchWindowException, WebDriverException
import rtcstatsTrace

def streamModeEnabled(dualLayout, mirrorStream):
    """Stream mode gate: the panel mirror is streamed as the slide source
    (CDP capture + permanent MJPEG pull). PURE: both values are env
    strings; only "true" enables, and DUAL_SCREEN_LAYOUT is authoritative
    (MIRROR_STREAM alone does nothing)."""
    return dualLayout == "true" and mirrorStream == "true"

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
        self.mirrorSpeakerState = None
        self.mirrorStream = None
        # Stream mode: the IVR already established the permanent pull + floor
        # (logo on the 2nd screen), so the floor starts HELD. checkStreamedSlide
        # then follows the flux (dual screen on / share) to release it back to
        # mono when there is no content for the 2nd screen.
        self._streamFloorHeld = self.streamMode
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
        """Pure decision for the panel mirror, one call per manageLayout tick.

        state keys (read in-page by manageLayout): dualScreenOn, screenShared,
        streamedSlide, mirrorOn, stale. panelOpen is no longer read
        (re-ruled 2026-12-04): BY_DEFAULT joins arrive with no panel open,
        so it cannot gate the start — and the mirror may run with no panel
        mounted (empty columns, keys 3/5 fill them), so it cannot gate the
        stop either. Share always wins: the mirror is never started while a
        share is active, and is stopped if one starts mid-extract. Stale is
        the only running-mirror stop besides master-off and share: the pump
        only ever opens panels, so a legitimately panel-less mirror is not
        a teardown case — it is the default BY_DEFAULT state.
        """
        share = bool(state.get("screenShared") or state.get("streamedSlide"))
        if share:
            return "stop" if state.get("mirrorOn") else "noop"
        if not state.get("dualScreenOn"):
            return "stop" if state.get("mirrorOn") else "noop"
        if state.get("mirrorOn"):
            return "stop" if state.get("stale") else "noop"
        return "start"

    def streamFloorAction(self, state, floorHeld):
        """Pure decision for the stream-mode floor: the floor FOLLOWS KEY 6
        (dualScreenOn). Held while the dual screen is on — the 2nd screen then
        shows the mirror composite (or the share content, which takes over only
        while key 6 is on — the SlideStreamer is itself gated on dualScreenOn) —
        and released the moment key 6 is off, so the layout returns to mono even
        if a share is active. screenShared is a CONTENT variant, not a floor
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
            js = """
            if (window.meeting.dualScreenOn && !window.meeting.slideStreamer) {
                console.log('[INFO] Setting up dual screen layout...');
                try {
                    meeting.slideStreamer = new SlideStreamer({
                        selector: meeting.slideSelector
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
            self.driver.execute_script(js, slideRes)
            self.dualScreenLayout()
            self.managePanelMirror()
        else: # single screen layout by default (nothing to do)
            return

    def managePanelMirror(self):
        # Adaptive dual screen, no-share mode: mirror the side panels
        # (chat/participants) as columns into a second tab and reflow the
        # main screen. The mirror may run with no panel mounted (BY_DEFAULT
        # arrival — empty columns until keys 3/5 enable them); the decision
        # is pure (panelMirrorAction, unit-tested) and this method only reads
        # the state in-page and applies the action.
        try:
            state = self.driver.execute_script(
                "return meeting && { dualScreenOn: !!meeting.dualScreenOn, "
                "screenShared: meeting.screenShareState ? meeting.screenShareState() : false, "
                "streamedSlide: !!(meeting.slideStreamer && meeting.slideStreamer.currentVideo), "
                "mirrorOn: !!(meeting.panelMirror && ['running','stale'].indexOf(meeting.panelMirror.state()) >= 0), "
                "stale: !!(meeting.panelMirror && meeting.panelMirror.isStale()), "
                "spkState: meeting.speakerMirror && meeting.speakerMirror.state ? meeting.speakerMirror.state() : null }")
        except NoSuchWindowException:
            print("Chromium window closed", flush=True)
            self.driver = None
            return
        except WebDriverException as e:
            print(f"Error reading panel mirror state: {e}", flush=True)
            return
        action = self.panelMirrorAction(state or {})
        if action == "start":
            if self.streamMode:
                # The permanent pull is already up (established in the
                # IVR); hand the mirror tab its canvas-path config before
                # it starts. A failure here is logged, not fatal: the
                # CDP path keeps covering the capture.
                try:
                    self.driver.execute_script("meeting.mirrorCfg = arguments[0];", self._mirrorCfg())
                except WebDriverException as e:
                    print(f"Error injecting mirror config: {e}", flush=True)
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
        if self.streamMode:
            # Feed the CDP capture loop: on "full" the JS canvas path owns
            # the frames and the capture holds still.
            self.mirrorSpeakerState = (state or {}).get("spkState")

    def _mirrorCfg(self):
        from mirrorStream import parseVidSize, parseIntEnv
        w, h = parseVidSize(os.getenv("VID_SIZE_SLIDE"))
        return {"width": w, "height": h, "fill": True,
                "stream": {"wsUrl": "ws://127.0.0.1:8080/ws",
                           "fps": parseIntEnv("MIRROR_STREAM_FPS", 25),
                           "quality": 0.85,
                           "resMax": w}}

    def checkStreamedSlide(self):
        if not self.driver:
            return
        if self.streamMode:
            # The pull is permanent (established in the IVR); the floor
            # follows the flux (dual screen on / share).
            self._manageStreamFloor()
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
                from mirrorStream import MirrorStream, parseVidSize, parseIntEnv
                w, h = parseVidSize(os.getenv("VID_SIZE_SLIDE"))
                self.mirrorStream = MirrorStream(
                    cdpPort=parseIntEnv("MIRROR_CDP_PORT", 9333),
                    wsUrl="ws://127.0.0.1:8080/ws",
                    width=w, height=h,
                    stateGet=lambda: self.mirrorSpeakerState)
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

            while self.room:
                self.checkStreamedSlide()
                self.manageLayout()
                self.interact()
                self.readPairingCode(self.driver)
        except Exception as e:
            print("Error while browsing: {}".format(e), flush=True)

    def stop(self):
        try:
            if self.mirrorStream:
                self.mirrorStream.stop()
            if self.streamMode:
                # The pull was permanent (floorreq in the IVR); the floor
                # follows the flux — release it with the meeting.
                subprocess.run(['echo "/floorrel" | netcat -q 1 127.0.0.1 5555'], shell=True)
                self._streamFloorHeld = False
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
