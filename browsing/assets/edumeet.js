class EduMeet extends UIHelper {
    constructor(domain, roomName, displayName, lang, prompts, token, audioOnly, dualScreenOn) {
        super();
        this.domain = domain;
        this.roomName = roomName;
        this.displayName = displayName;
        this.lang = lang;
        this.token = token;
        this.joined = false;
        this.dualScreenOn = String(dualScreenOn).toLowerCase() == 'true';
        this.slideSelector = "video[data-edumeet-slide='true']";
    }

    // Since 4.2-20261118 eduMEET marks its controls and videos with data-edumeet-* attributes
    // (docs/browser-automation.md of edumeet-client). They do not depend on the language of the
    // page. Older clients are driven by their English and French labels.
    _control(name) {
        return document.querySelector(`[data-edumeet-control="${name}"]`);
    }

    // True or false from data-edumeet-on, null on a client without it.
    _isOn(name) {
        const el = this._control(name);
        if (!el || !el.hasAttribute('data-edumeet-on')) return null;
        return el.getAttribute('data-edumeet-on') === 'true';
    }

    _pageState() {
        return document.documentElement.getAttribute('data-edumeet-state');
    }

    _leaveButton() {
        return this._control('leave') || this._findAriaButton(['LEAVE', 'QUITTER']);
    }

    _inMeeting() {
        const state = this._pageState();
        return state !== null ? state === 'joined' : !!this._leaveButton();
    }

    async join() {
        try {
            console.log('[INFO] Waiting for display name input...');
            let nameInput;
            try {
                nameInput = await this.waitForElement(
                    "[data-edumeet-control='name'], input[type='text']", { visible: true });
            } catch (e) {
                console.error('[✗] Name field not found:', e);
                return;
            }
            nameInput = this._control('name') || nameInput;
            const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            nativeInputValueSetter.call(nameInput, this.displayName);
            nameInput.dispatchEvent(new Event('input', { bubbles: true }));
            console.log('[✓] Name field filled');
            console.log('[INFO] Clicking JOIN...');
            if (!await this._clickJoinUntilInMeeting(120000)) {
                console.error('[✗] In-meeting toolbar not found after JOIN retries');
                return;
            }
            this.blockerFocus();
            this.joined = true;
            this._startSlideTracker();
            console.log('[✓] Joined the meeting');
        } catch (error) {
            console.error('[✗] Prejoin process failed:', error);
        }
    }

    // The shared-presentation video: marked as such by eduMEET, one of the others first. On an
    // older client it is detected in two levels:
    // 1. NAME: every tile (video or avatar) shows the participant
    //    name in a stable MUI chip (.MuiChip-label, same family as
    //    .MuiBadge-badge). When someone shares with the camera on,
    //    the name appears on two tiles (share tile + camera tile).
    // 2. SIZE FALLBACK: if the name appears only once — the sharer's
    //    avatar tile is not rendered while they share with the camera
    //    off — capture when the largest video's long
    //    edge is >= 500px
    _findShareVideo() {
        if (document.querySelector('video[data-edumeet-video]')) {
            const shares = [...document.querySelectorAll('video[data-edumeet-video="screen"]')]
                .filter(v => v.videoWidth > 0);
            return shares.find(v => v.hasAttribute('data-edumeet-video-id')) || shares[0] || null;
        }
        const nameMatches = (a, b) => {
            if (!a || !b) return false;
            if (a === b) return true;
            for (const t of [a, b]) {
                if (t.endsWith('…') || t.endsWith('...')) {
                    const base = t.replace(/[.…]+$/, '').trim();
                    const other = (t === a) ? b : a;
                    if (base.length >= 4 && other.startsWith(base)) return true;
                }
            }
            return false;
        };

        const tileName = (video) => {
            let el = video.parentElement;
            for (let k = 0; k < 6 && el; k++) {
                const chip = el.querySelector('.MuiChip-label');
                if (chip) return chip.textContent.trim();
                el = el.parentElement;
            }
            return null;
        };

        // Self-exclusion: the tile labeled with our own display name is our
        // camera — never a shared presentation (matters when our webcam is
        // high-res, e.g. a simulated 1280x720+ source). edumeet prefixes our
        // own name chip with "(Me) " (localized), so match either the raw
        // display name or the "(Me) " prefixed form.
        const isSelf = (name) =>
            !!name && (nameMatches(name, this.displayName)
                       || nameMatches(name.replace(/^\(Me\)\s*/i, ''), this.displayName));
        const candidate = [...document.querySelectorAll('video')]
            .filter(v => v.videoWidth > 0 && !isSelf(tileName(v)))
            .sort((a, b) => (b.videoWidth * b.videoHeight) - (a.videoWidth * a.videoHeight))[0];
        if (!candidate) return null;
        const name = tileName(candidate);
        if (name) {
            const count = [...document.querySelectorAll('.MuiChip-label')]
                .filter(c => nameMatches(name, c.textContent.trim())).length;
            if (count >= 2) return candidate;
        }
        if (Math.max(candidate.videoWidth, candidate.videoHeight) >= 500) return candidate;
        return null;
    }

    // The native separator between the presentation area and the filmstrip
    // (aria-valuemin=19, aria-valuemax~87, default 76). Keyboard controllable.
    _findSlideSeparator() {
        return document.querySelector('[role="separator"][aria-label="Resize video areas"]')
            || document.querySelector('div[role="separator"][tabindex="0"]');
    }

    // Observed separator state: true = large share (value >= 71), false = small
    // (value <= 70), null = separator not present (not in a meeting yet).
    slidePinState() {
        const sep = this._findSlideSeparator();
        if (!sep) return null;
        const v = parseInt(sep.getAttribute('aria-valuenow'), 10);
        return Number.isFinite(v) ? v >= 71 : null;
    }

    // Set the separator to the extreme for `key` (Home = min/small share,
    // End = max/large share) and report the resulting state.
    _setSlideSeparator(key) {
        const sep = this._findSlideSeparator();
        if (!sep) return Promise.resolve({ ok: false, pinned: null });
        sep.focus();
        const ev = (type) => new KeyboardEvent(type, {
            key: key, code: key, keyCode: key === 'Home' ? 36 : 35, which: key === 'Home' ? 36 : 35,
            bubbles: true, cancelable: true
        });
        sep.dispatchEvent(ev('keydown'));
        sep.dispatchEvent(ev('keyup'));
        // React updates aria-valuenow asynchronously — read after a short wait.
        return new Promise(resolve => setTimeout(() => {
            const pinned = this.slidePinState();
            resolve({
                ok: pinned !== null && (key === 'Home' ? pinned === false : pinned === true),
                pinned: pinned
            });
        }, 300));
    }

    // "pinned" = share shown large (dual-screen off). Returns Promise<{ok, pinned}>.
    pinSlide() { return this._setSlideSeparator('End'); }

    // unpin = share shown small at the left (dual-screen on).
    unpinSlide() { return this._setSlideSeparator('Home'); }

    async slideShot() {
        try {
            // Fast path: the slide tracker (running after join) marks the
            // share video with data-edumeet-slide. Fallback: full detection
            // (covers the <1s tracker lag and non-dual-screen sessions).
            const wait = ms => new Promise(res => setTimeout(res, ms));
            let video = document.querySelector(this.slideSelector) || this._findShareVideo();
            const maxWait = 2000;
            const step = 100;
            let waited = 0;
            while (!video && waited < maxWait) {
                await wait(step);
                waited += step;
                video = document.querySelector(this.slideSelector) || this._findShareVideo();
            }
            if (!video) {
                return null;
            }
            // await the video to have valid dimensions
            if (!video.videoWidth || !video.videoHeight) {
                await new Promise(resolve => {
                    const onLoaded = () => {
                        video.removeEventListener('loadeddata', onLoaded);
                        resolve();
                    };
                    // fallback timeout if the event doesn't arrive
                    const t = setTimeout(() => {
                        video.removeEventListener('loadeddata', onLoaded);
                        resolve();
                    }, 1000);
                    video.addEventListener('loadeddata', onLoaded);
                });
            }
            const width = video.videoWidth || video.clientWidth || 640;
            const height = video.videoHeight || video.clientHeight || Math.round(width * 9 / 16);
            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');

            ctx.drawImage(video, 0, 0, width, height);

            const dataURL = canvas.toDataURL('image/png');
            if (!dataURL) {
                return null;
            }
            // return the base64 part (without "data:image/png;base64,")
            return dataURL.split(',')[1];
        } catch (e) {
            console.error("slideShot failed:", e);
            return null;
        }
    }

    // Click JOIN and keep retrying while the app is still on the pre-join screen.
    // The first click can be swallowed if edumeet has not finished initializing;
    // the JOIN button disappearing is the reliable signal the click was accepted,
    // so we only re-click while the JOIN button is still present.
    async _clickJoinUntilInMeeting(timeout) {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
            if (this._inMeeting()) {
                return true;
            }
            const joinButton = this._control('join') || [...document.querySelectorAll('button')]
                .find(b => (b.innerText || b.textContent || '').trim().toUpperCase().includes('JOIN'));
            if (joinButton) {
                joinButton.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
                console.log('[~] JOIN clicked, waiting for the in-meeting toolbar...');
            }
            await new Promise(res => setTimeout(res, 2000));
        }
        return this._inMeeting();
    }

    // Match a button by its aria-label against a list of localized labels
    // (EN/FR), case-insensitively. Returns the button or null.
    _findAriaButton(labels) {
        return [...document.querySelectorAll('button')].find(b =>
            labels.includes((b.getAttribute('aria-label') || '').trim().toUpperCase()));
    }

    _press(name, labels) {
        const control = this._control(name);
        if (!control) return this._clickAria(labels);
        control.click();
        console.log('[✓] Toggled: ' + name);
        return true;
    }

    _clickAria(labels) {
        for (const label of labels) {
            const btn = [...document.querySelectorAll('button')]
                .find(b => (b.getAttribute('aria-label') || '').toUpperCase().includes(label.toUpperCase()));
            if (btn) {
                btn.click();
                console.log('[✓] Toggled: ' + label);
                return true;
            }
        }
        console.warn('[!] No matching button for: ' + labels.join(' / '));
        return false;
    }

    interact(key) {
        if (key == '1') {
            this._press('mic', ['audio']);
        } else if (key == '2') {
            this._press('webcam', ['video', 'vidéo']);
        } else if (key == '3' || key == 'c') {
            this._press('chat', ['chat']);
        } else if (key == '4') {
            this._press('raisehand', ['hand', 'main']);
        } else if (key == '5') {
            this._press('participants', ['participants']);
        } else if (key == '6') {
            this.dualScreenOn = !this.dualScreenOn;
            console.log('[~] dualScreenOn: ' + this.dualScreenOn);
        } else if (key == 's' || key == 'q') {
            // A repeated s or q changes nothing. Without a state it toggles.
            if (this._isOn('screenshare') !== (key == 's')) {
                this._press('screenshare', ['sharing', 'partage']);
            }
        } else {
            console.warn('[!] Unknown DTMF key: ' + key);
        }
    }

    getParticipantNum() {
        const control = this._control('participants');
        if (control && control.hasAttribute('data-edumeet-count')) {
            return parseInt(control.getAttribute('data-edumeet-count'), 10);
        }
        const btn = this._findAriaButton(['SHOW PARTICIPANTS', 'HIDE PARTICIPANTS',
                                          'AFFICHER LES PARTICIPANTS', 'MASQUER LES PARTICIPANTS']);
        if (!btn) return null;
        const badge = btn.querySelector('.MuiBadge-badge');
        if (!badge) return null;
        const n = parseInt(badge.textContent, 10);
        return Number.isNaN(n) ? null : n;
    }

    // The UI's own state, for the control panel. Never throws — a missing
    // control reads as its neutral state, so the command can be issued
    // before the join as well.
    uiState() {
        return {
            media: this.mediaState(),
            panels: this.panelState(),
            screenShare: this.screenShareState(),
            dualScreen: this.dualScreenOn,
            reactions: false // no reaction UI: the panel hides its emoji row
        };
    }

    // Without the attributes, the toolbar Fabs carry their state in localized (EN/FR) aria-labels,
    // in the MuiFab-primary class, or in the icon. The audio/video labels
    // name the action a press would perform, so the "Mute audio" Fab is the
    // mic ON.
    _normalizeLabel(label) {
        return (label || '').trim()
            .replace(/[\u2019\u02BC]/g, "'").toUpperCase();
    }

    // Find a toolbar Fab by its known localized labels (both states).
    _fabWithLabels(labels) {
        return [...document.querySelectorAll('button')].find(b =>
            labels.includes(this._normalizeLabel(b.getAttribute('aria-label'))));
    }

    mediaState() {
        const microphone = this._isOn('mic');
        const camera = this._isOn('webcam');
        if (microphone !== null || camera !== null) {
            if (!this._inMeeting()) return null;
            return {
                microphone: microphone === true,
                camera: camera === true,
                canPublishMicrophone: null,
                canPublishCamera: null
            };
        }
        const MIC_ON = ["MUTE AUDIO", "DÉSACTIVER L'AUDIO"];
        const CAM_ON = ["STOP VIDEO", "ARRÊTER LA VIDÉO"];
        const mic = this._fabWithLabels(MIC_ON.concat(["UNMUTE AUDIO", "RÉACTIVER L'AUDIO"]));
        const cam = this._fabWithLabels(CAM_ON.concat(["START VIDEO", "DÉMARRER LA VIDÉO"]));
        if (!mic && !cam) return null; // not in the meeting yet
        return {
            microphone: !!mic && MIC_ON.includes(
                this._normalizeLabel(mic.getAttribute('aria-label'))),
            camera: !!cam && CAM_ON.includes(
                this._normalizeLabel(cam.getAttribute('aria-label'))),
            canPublishMicrophone: null,
            canPublishCamera: null
        };
    }

    panelState() {
        // The chat/participants toggle Fabs take the MuiFab-primary color
        // class while their panel is open; their labels never change.
        const isPrimary = (b) =>
            !!b && (b.className || '').indexOf('MuiFab-primary') !== -1;
        // HIDE variants included defensively: the state comes from the
        // class, the label only locates the Fab.
        const chat = this._fabWithLabels(
            ["SHOW CHAT", "HIDE CHAT", "AFFICHER LE CHAT", "MASQUER LE CHAT"]);
        const participants = this._fabWithLabels(["SHOW PARTICIPANTS", "HIDE PARTICIPANTS",
            "AFFICHER LES PARTICIPANTS", "MASQUER LES PARTICIPANTS"]);
        const hand = this._fabWithLabels(["RAISE HAND", "LEVER LA MAIN"]);
        const state = (name, legacy) => this._isOn(name) ?? legacy;
        return {
            chat: state('chat', isPrimary(chat)),
            participants: state('participants', isPrimary(participants)),
            handRaised: state('raisehand', this._handRaised(hand))
        };
    }

    // The raise-hand Fab keeps its label in both states; only its icon
    // toggles. An unknown icon (bundle change) degrades to "not raised".
    _handRaised(hand) {
        if (!hand) return false;
        const icon = hand.querySelector('svg path');
        if (!icon) return false;
        return (icon.getAttribute('d') || '').indexOf('M13 24c-3.26') === 0;
    }

    // A screen being shared, by anyone — what slideShot captures.
    screenShareState() {
        return document.querySelector(this.slideSelector) !== null
            || this._findShareVideo() !== null;
    }

    hasLeft() {
        if (!this.joined) return false;
        const html = document.documentElement;
        if (html.hasAttribute('data-edumeet-state')) {
            return this._pageState() === 'left' || html.hasAttribute('data-edumeet-reason');
        }
        return !this._leaveButton();
    }

    // Keeps the data-edumeet-slide marker in sync with the shared-presentation
    // video, so the shared SlideStreamer (fixed selector) can start/stop.
    _startSlideTracker() {
        const sync = () => {
            const share = this._findShareVideo();
            const marked = document.querySelector(this.slideSelector);
            let changed = false;
            if (share) {
                if (marked !== share) {
                    if (marked) marked.removeAttribute('data-edumeet-slide');
                    share.setAttribute('data-edumeet-slide', 'true');
                    changed = true;
                }
            } else if (marked) {
                // Sticky: the detection fails when the share is pinned small and
                // the sharer's camera is off (name x1, long edge < 500). Keep the
                // marker while the stream is alive; remove it only when the
                // element is gone from the DOM or its stream stopped.
                if (!marked.isConnected || !marked.videoWidth) {
                    marked.removeAttribute('data-edumeet-slide');
                    changed = true;
                }
            }
            if (changed && window.meeting && window.meeting.slideStreamer) {
                window.meeting.slideStreamer.checkState();
            }
        };
        this._slideSync = sync;
        this._stopSlideTracker();
        this._slideTrackerObserver = new MutationObserver(sync);
        this._slideTrackerObserver.observe(document.body, { childList: true, subtree: true });
        this._slideTrackerInterval = setInterval(sync, 1000);
        sync();
    }

    _stopSlideTracker() {
        if (this._slideTrackerObserver) {
            this._slideTrackerObserver.disconnect();
            this._slideTrackerObserver = null;
        }
        if (this._slideTrackerInterval) {
            clearInterval(this._slideTrackerInterval);
            this._slideTrackerInterval = null;
        }
        this._slideSync = null;
    }

    async leave() {
        this._stopSlideTracker();
        try {
            const deadline = Date.now() + 20000;
            while (Date.now() < deadline) {
                if (!this._inMeeting()) {
                    console.log('[✓] Left the meeting');
                    return;
                }
                // The confirm dialog is the one that holds a YES/OUI button.
                // Other dialogs (e.g. settings) may be open at the same time,
                // so scan all of them instead of taking the first match in the DOM.
                const yes = this._control('leave-confirm') ||
                    [...document.querySelectorAll('.MuiDialog-root, [role="dialog"]')]
                        .flatMap(d => [...d.querySelectorAll('button')])
                        .find(b => ['YES', 'OUI'].includes((b.innerText || '').trim().toUpperCase()));
                if (yes) {
                    yes.click();
                    console.log('[✓] Leave confirmed');
                    return;
                }
                // No confirm dialog yet: (re)click Leave. The click can be
                // swallowed like the JOIN one, so retry while the button is
                // still present.
                const leaveBtn = this._leaveButton();
                if (leaveBtn) {
                    leaveBtn.click();
                    console.log('[~] Leave clicked, waiting for the confirm dialog...');
                }
                await new Promise(res => setTimeout(res, 1500));
            }
            console.warn('[✗] Leave failed: confirm dialog did not appear in time');
        } catch (e) {
            console.error('[✗] Leave failed:', e);
        }
    }

    async sendChat(message) {
        try {
            const marked = !!this._control('chat');
            const inputSelector = marked ? '[data-edumeet-control="chat-input"]' : "input[type='text']";
            const chatInputVisible = [...document.querySelectorAll(inputSelector)]
                .some(e => e.offsetParent !== null);
            if (!chatInputVisible) {
                const chatBtn = this._control('chat') ||
                    this._findAriaButton(['SHOW CHAT', 'HIDE CHAT',
                                          'AFFICHER LE CHAT', 'MASQUER LE CHAT']);
                if (!chatBtn) {
                    console.warn('[!] Chat button not found');
                    return false;
                }
                chatBtn.click();
            }
            const input = await this.waitForElement(inputSelector, { visible: true }, 5000);
            const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            nativeInputValueSetter.call(input, message);
            input.dispatchEvent(new Event('input', { bubbles: true }));
            let sendBtn = this._findAriaButton(['ENTER CHAT MESSAGE...', 'ENTRER UN MESSAGE']);
            if (marked) {
                sendBtn = this._control('chat-send');
                for (let i = 0; i < 40 && sendBtn && sendBtn.disabled; i++) {
                    await new Promise(res => setTimeout(res, 50));
                }
            }
            if (!sendBtn) {
                console.warn('[!] Chat send button not found');
                return false;
            }
            sendBtn.click();
            return true;
        } catch (e) {
            console.warn('[!] sendChat failed:', e);
            return false;
        }
    }
}

window.EduMeet = EduMeet;
window.Browsing = EduMeet;
