// 2nd-screen right rail: the labels visio.js passes to PanelMirror's rail
// setters (setRailInfo/setQr/setDtmf). The gateway-injected mirrorCfg.rail
// carries only the DATA (meeting name/sip, DTMF image); the labels come
// from the app's lang here (the gateway does not know the app's locales).
// An unknown lang falls back to fr.
const RAIL_LABELS = {
    fr: {
        meeting: "Nom de la réunion",
        web: "Depuis un ordinateur",
        sip: "Depuis une salle de visioconférence (SIP)",
        phone: "Par téléphone",
        code: "Code",
        qrTitle: "Piloter depuis votre téléphone",
        qrCode: "Code",
        dtmf: "Menu DTMF"
    },
    en: {
        meeting: "Meeting name",
        web: "From a computer",
        sip: "From a video conference room (SIP)",
        phone: "By phone",
        code: "Code",
        qrTitle: "Control from your phone",
        qrCode: "Code",
        dtmf: "DTMF menu"
    }
};

class Visio extends UIHelper{
    constructor(domain, roomName, displayName, lang, prompts, token, audioOnly, dualScreenOn) {
        super();
        this.domain = domain;
        this.roomName = roomName;
        this.displayName = displayName;
        this.lang = lang;
        this.token = token;
        this.joined = false;
        this.passwordPrompt = JSON.parse(prompts)[lang]['password'];
        this.slideSelector = "video.lk-participant-media-video[data-lk-source='screen_share']";
        this.dualScreenOn = dualScreenOn.toLowerCase() == 'true';
        // Rail QR card: the last pairingCode pushed to the mirror document
        // (the per-tick pump re-pushes only on a change; a stop clears it so
        // the next start re-pushes into the fresh document).
        this._lastQrCode = '';
        // Rail info card: the one-shot phone read from the app's info
        // panel (see _fetchPhoneInfo) — {phone, code} or null until it
        // resolves; the number is static for the meeting's lifetime, so
        // it is cached and never re-read.
        this._phoneInfo = null;
        this._phoneFetching = false;
        // Speaker-video overlay (key 7): the live tile selectors
        // The app sets data-lk-audio-muted on the tile itself; 
        // the red badge rendered over it is a lagging decoration 
        // of the same state, not a reliable marker.
        this.speakerSelectors = {
            tileSel: ".lk-participant-tile",
            cameraSel: "video.lk-participant-media-video[data-lk-source='camera']",
            // A share tile ("<name>'s screen") — the tile itself carries
            // data-lk-source in the live app. The speaker lookup skips
            // these (they share the sharer's identity but have no camera
            // video); see SpeakerMirror._tileByKey/_shareTileByKey.
            shareTileSel: "[data-lk-source='screen_share']",
            micMutedSel: '[data-lk-audio-muted="true"]',
            // Received-audio level detection (the app's
            // native speaking marker does not fire for the load, so the
            // loudest sustained received audio picks the speaker).
            // Presence of this key turns the detector on; the values are
            // the LevelDetector defaults.
            detectorOpts: { takeMs: 500, margin: 1.5, absThr: 0.01, dropMs: 1500 }
        };
    }

    async join() {
        try {
            console.log('[INFO] Waiting for display name input...');
            let nameInput;
            try {
                nameInput = await this.waitForElement("input[type='text']", { visible: true });
            } catch (e) {
                console.error('[✗] Name field not found:', e);
                return;
            }
            const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            nativeInputValueSetter.call(nameInput, this.displayName);
            nameInput.dispatchEvent(new Event('input', { bubbles: true }));
            console.log('[✓] Name field detected and filled');

            console.log('[INFO] Submitting join form...');
            let joinButton;
            try {
                joinButton = await this.waitForElement("button[type='submit']", { clickable: true });
            } catch (e) {
                console.error('[✗] Join button not found:', e);
                return;
            }
            joinButton.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
            console.log('[✓] Join form submitted');
            this.blockerFocus();
            this.joined = true;
        } catch (error) {
            console.error('[✗] Prejoin process failed:', error);
        }
    }

    async slideShot() {
        try {
            const selector = "video.lk-participant-media-video[data-lk-source='screen_share']";
            // short wait for the element to appear if necessary
            const wait = ms => new Promise(res => setTimeout(res, ms));
            let video = document.querySelector(selector);
            const maxWait = 2000;
            const step = 100;
            let waited = 0;
            while (!video && waited < maxWait) {
                await wait(step);
                waited += step;
                video = document.querySelector(selector);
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
    _PIN_ICONS = {
        unpin: {
            // icon "pin crossed out" : present when the video IS pinned (click = unpin)
            path: 'M20.9701 17.1716 19.5559 18.5858 16.0214 15.0513',
            announce: ['no longer pinned', "n'est plus épinglé"],
        },
        pin: {
            // "simple pin" : present when the video is NOT pinned (click = pin)
            path: 'M18 3V5H17V11L19',
            announce: ['is pinned', 'est épinglé'],
        },
    };

    _visibleButtonsWithIcon(path) {
    return [...document.querySelectorAll('button')]
        .filter(b => b.offsetParent !== null)
        .filter(b => b.querySelector(`svg.remixicon path[d^="${path}"]`));
    }

    _togglePin(action) {
        const video = document.querySelector(this.slideSelector);
        if (!video) return Promise.resolve({ ok: false, pinned: null });

        const oppositeAction = action === 'pin' ? 'unpin' : 'pin';
        const { path, announce } = this._PIN_ICONS[action];
        const oppositePath = this._PIN_ICONS[oppositeAction].path;

        const matches = this._visibleButtonsWithIcon(path);
        const button = matches[0];

        if (!button) {
            const alreadyThere = this._visibleButtonsWithIcon(oppositePath).length > 0;
            return Promise.resolve(
                alreadyThere
                    ? { ok: true, pinned: action === 'pin' }
                    : { ok: false, pinned: null }
            );
        }

        button.click();
        return this._waitForAnnounce(announce, 2000).then(confirmed => ({
            ok: confirmed,
            pinned: this._visibleButtonsWithIcon(this._PIN_ICONS.unpin.path).length > 0,
        }));
    }

    pinSlide() {
        let succeeded = this._togglePin('pin');
        if (succeeded){
            const forceStyle = document.getElementById("slide-streamer-force-style");
            if (forceStyle) forceStyle.remove();
        }
        return succeeded;
    }
    unpinSlide() { return this._togglePin('unpin'); }

    _waitForAnnounce(needles, timeout = 2000) {
        return new Promise(resolve => {
            const region = document.querySelector('[data-announce-channel="global"]');
            if (!region) return resolve(false);

            const matches = () => {
                const t = region.textContent.toLowerCase();
                return needles.some(n => t.includes(n.toLowerCase()));
            };

            if (matches()) return resolve(true);

            const obs = new MutationObserver(() => {
                if (matches()) { obs.disconnect(); clearTimeout(timer); resolve(true); }
            });
            obs.observe(region, { childList: true, subtree: true, characterData: true });
            const timer = setTimeout(() => { obs.disconnect(); resolve(false); }, timeout);
        });
    }

    mediaState() {
        const el = document.getElementById('media-state');
        if (!el) {
            console.error('[✗] media-state element not found');
            return null;
        }
        // Publish permissions are optional: they are only exposed by Visio
        // instances that carry the can-publish attributes. Undefined is
        // reported as null so that a client can tell "not allowed to publish"
        // from "this instance does not say", instead of assuming the former.
        const canPublish = (value) =>
            value === undefined ? null : value === 'true';
        return {
            microphone: el.dataset.microphoneEnabled === 'true',
            camera: el.dataset.cameraEnabled === 'true',
            canPublishMicrophone: canPublish(el.dataset.canPublishMicrophone),
            canPublishCamera: canPublish(el.dataset.canPublishCamera)
        };
    }
    microphone(param) {
        const state = this.mediaState();
        if (!state) {
            return;
        }

        const shouldToggle = (param === 'on' && !state.microphone) ||
                             (param === 'off' && state.microphone);

        if (shouldToggle) {
            const microphoneButton = document.querySelector('[aria-label*="Ctrl+d"]');
            if (!microphoneButton) {
                console.error('[✗] Microphone button not found');
                return;
            }
            microphoneButton.click();
        }
    }
    camera(param) {
        const state = this.mediaState();
        if (!state) {
            return;
        }

        const shouldToggle = (param === 'on' && !state.camera) ||
                             (param === 'off' && state.camera);

        if (shouldToggle) {
            const cameraButton = document.querySelector('[aria-label*="Ctrl+e"]');
            if (!cameraButton) {
                console.error('[\u2717] Camera button not found');
                return;
            }
            cameraButton.click();
        }
    }
    async reaction(name) {
        const known = ['thumbs-up', 'thumbs-down', 'clapping-hands', 'red-heart',
                       'face-with-tears-of-joy', 'face-with-open-mouth',
                       'party-popper', 'folded-hands'];
        if (!known.includes(name)) {
            console.error('[✗] Unknown reaction: ' + name);
            return false;
        }
        const toggle = document.querySelector('[data-attr="reactions-toggle"]');
        if (!toggle) {
            console.error('[✗] Reactions toggle not found');
            return false;
        }
        if (toggle.getAttribute('aria-expanded') !== 'true') {
            toggle.click();
        }
        try {
            const button = await this.waitForElement(
                '[data-attr="send-reaction-' + name + '"]', { clickable: true }, 2000);
            button.click();
        } catch (e) {
            console.error('[✗] Reaction button not reachable: ' + name);
            return false;
        } finally {
            if (toggle.getAttribute('aria-expanded') === 'true') {
                toggle.click();
            }
        }
        return true;
    }
    uiState() {
        return {
            media: this.mediaState(),
            panels: this.panelState(),
            screenShare: this.screenShareState()
        };
    }
    screenShareState() {
        // A screen being shared, by anyone — the room's own content included:
        // what slideShot captures, found the same way.
        return document.querySelector("video[data-lk-source='screen_share']") !== null;
    }
    /*
     * Panel mirror (adaptive dual screen, no-share mode).
     *
     * When dualScreenOn is set and no screen share is active, the open side
     * panel (chat or participants) is mirrored live into a second tab while
     * the main screen reflows to the "panel closed" look. The Python
     * coordinator (manageLayout) decides start/stop each tick; these three
     * methods are its interface. startPanelMirror() is the only one gated
     * on dualScreenOn — stop must still work after the flag flips off.
     */
    startPanelMirror() {
        if (!this.dualScreenOn) {
            return false;
        }
        // Gateway-injected mirror config (absent in dev — cfg = {} keeps
        // today's behavior: the fixed dual layout, speaker overlay off).
        const cfg = this.mirrorCfg || {};
        if (!this.panelMirror) {
            // Dual mode: the mirror shows chat and participants side by
            // side and a 1 Hz pump inside the mirror keeps both fresh by
            // flipping which panel the app has mounted (it only ever
            // clicks the OPEN button of a panel, so it cannot close one).
            // The gateway may give the mirror an explicit size and fill:
            // then the columns flex to fill the whole window (stream
            // mode) instead of the fixed 740px layout.
            const pmOpts = {
                panels: [
                    { name: 'chat',
                      openBtn: 'button[data-attr*="controls-chat-closed"]',
                      isOpen: () => !!document.querySelector('[data-attr="controls-chat-open"]') },
                    { name: 'participants',
                      openBtn: 'button[data-attr*="controls-participants-closed"]',
                      isOpen: () => !!document.querySelector('[data-attr="controls-participants-open"]') }
                ]
            };
            if (cfg.width) pmOpts.width = cfg.width;
            if (cfg.height) pmOpts.height = cfg.height;
            if (cfg.fill) pmOpts.fill = true;
            this.panelMirror = new PanelMirror('.lk-video-conference aside', pmOpts);
        }
        const started = this.panelMirror.start();
        if (started) {
            this.panelMirror.applyExtraction(true);
            // The key-7 speaker-video overlay shares the mirror tab.
            if (!this.speakerMirror) {
                const spkOpts = Object.assign({}, this.speakerSelectors);
                this.speakerMirror = new SpeakerMirror(this.panelMirror.tab(),
                    spkOpts);
                this.speakerMirror.start();
                // A meeting restart destroyed + recreated the overlay (a
                // share no longer does — the mirror window survives a
                // share): restore 'full' if it was established before the
                // restart (the user's ruling — at the end of a
                // presentation the speaker video comes back). The 'slot'
                // default needs no restore.
                if (this._speakerWasFull) {
                    this.speakerMirror.setState('full');
                    this._speakerWasFull = false;
                }
            }
            // The right rail's meeting-info + DTMF cards (gateway data +
            // the app's labels/web URL). The mirror document is rebuilt on
            // every start, so the rail is re-applied on every start.
            if (cfg.rail) {
                const labels = RAIL_LABELS[this.lang] || RAIL_LABELS.fr;
                this.panelMirror.setDtmf(cfg.rail.dtmf
                    ? { img: cfg.rail.dtmf, label: labels.dtmf }
                    : null);
                this._applyRailInfo();
                // One-shot phone read from the app's info panel: runs
                // after the rail is applied — it re-applies the card
                // (with the phone row) once the read resolves.
                if (cfg.rail.info) {
                    this._fetchPhoneInfo();
                }
            }
        }
        return started;
    }
    stopPanelMirror() {
        // The overlay dies with the mirror window. Remember whether it was
        // 'full' so a meeting restart (which destroys + recreates it — a
        // share no longer does) can restore it instead of losing the
        // user's key-7 state ('slot' is the default — nothing to restore).
        if (this.speakerMirror) {
            this._speakerWasFull = this.speakerMirror.state() === 'full';
            this.speakerMirror.destroy();
            this.speakerMirror = null;
        }
        // The rail's QR card dies with the mirror document: clear the
        // last-synced code so the next start re-pushes the current pairing
        // into the fresh document (a skipped re-push would leave the card
        // hidden while pairing is still active).
        this._lastQrCode = '';
        if (this.panelMirror) {
            this.panelMirror.stop();
        }
    }
    setPanelExtraction(on) {
        if (this.panelMirror) {
            this.panelMirror.applyExtraction(on);
        }
    }
    _mirrorRunning() {
        return this.panelMirror && this.panelMirror.state() === 'running';
    }
    /**
     * The rail's QR card (driven by the per-tick share pump). Reads
     * window.pairingInfo (the app's pairing state) and, only when the
     * pairing code CHANGES (this._lastQrCode), re-renders the card: a
     * pairing without a QR image, or no pairing at all, hides it. No-op
     * unless the mirror runs.
     */
    _syncRail() {
        if (!this._mirrorRunning()) return;
        const qr = window.pairingInfo;
        const code = qr ? qr.pairingCode : '';
        if (code === this._lastQrCode) return;
        this._lastQrCode = code;
        if (!qr || !qr.qrCodeB64) {
            this.panelMirror.setQr(null);
            return;
        }
        const labels = RAIL_LABELS[this.lang] || RAIL_LABELS.fr;
        let host = '';
        const m = (qr.pairingUrl || '').match(/^https?:\/\/([^\/]+)/);
        if (m) host = m[1];
        this.panelMirror.setQr({
            imgB64: qr.qrCodeB64,
            code: qr.pairingCode,
            host: host,
            labels: { title: labels.qrTitle, code: labels.qrCode }
        });
    }
    /**
     * The rail's info card: the gateway data (mirrorCfg.rail.info —
     * meeting name/sip) + the app's labels and web URL + the one-shot
     * phone read (this._phoneInfo — empty until it resolves). The
     * mirror document is rebuilt on every start, so startPanelMirror
     * re-applies it on every start; _fetchPhoneInfo re-applies it once
     * the phone read resolves.
     */
    _applyRailInfo() {
        const cfg = this.mirrorCfg || {};
        if (!cfg.rail || !cfg.rail.info) return;
        const labels = RAIL_LABELS[this.lang] || RAIL_LABELS.fr;
        const phoneInfo = this._phoneInfo || {};
        this.panelMirror.setRailInfo({
            name: cfg.rail.info.name,
            sip: cfg.rail.info.sip,
            web: this.roomName ? location.origin + '/' + this.roomName : '',
            phone: phoneInfo.phone || '',
            code: phoneInfo.code || '',
            labels: {
                meeting: labels.meeting,
                web: labels.web,
                sip: labels.sip,
                phone: labels.phone,
                code: labels.code
            }
        });
    }
    /**
     * One-shot: open the app's info panel, read the phone number +
     * access code (_readPhoneInfo), cache it (this._phoneInfo — the
     * number is static for the meeting's lifetime, so a cached read is
     * never repeated), and re-apply the rail card with the phone row.
     * The pump is held for the read: it flips the panel the app has
     * mounted, and would flip the info panel away mid-read;
     * _releasePhoneFetch() is the single release point (every exit
     * path), and that release is what lets the rotation resume.
     */
    _fetchPhoneInfo() {
        if (this._phoneInfo || this._phoneFetching) return;
        if (!this._mirrorRunning()) return;
        const btn = document.querySelector('[data-attr*="controls-info-closed"]');
        if (!btn) return;
        this._phoneFetching = true;
        this.panelMirror.setSendHold(true);
        btn.click();
        const start = Date.now();
        // Each timeout is one-shot: an exit path simply never schedules
        // the next tick, so the poller stops by construction. First tick
        // ~200 ms (the app's panel swap takes ~70 ms), then 150 ms.
        const tick = (delay) => {
            setTimeout(() => {
                const info = this._readPhoneInfo();
                if (info) {
                    this._phoneInfo = info;
                    this._releasePhoneFetch();
                    this._applyRailInfo();
                    return;
                }
                if (Date.now() - start >= 3000 || !this._mirrorRunning()) {
                    this._releasePhoneFetch();
                    return;
                }
                tick(150);
            }, delay);
        };
        tick(200);
    }
    /**
     * Read the phone number + access code from the mounted info panel:
     * the first two <p> elements of the side aside that carry a
     * <strong> child (the URL <p> has none, so it is excluded). Each
     * value is the <p>'s textContent minus its FIRST <strong>'s text,
     * trimmed — the labels are localized (a French deployment reads
     * differently), so the parse never matches label text, only
     * structure. {phone, code}, or null when the info panel is not
     * mounted, the block is absent, or the phone is empty.
     */
    _readPhoneInfo() {
        if (!document.querySelector('[data-attr="controls-info-open"]')) return null;
        const aside = document.querySelector('.lk-video-conference aside');
        if (!aside) return null;
        const ps = [...aside.querySelectorAll('p')]
            .filter(p => p.querySelector('strong'));
        if (ps.length < 2) return null;
        const value = (p) =>
            p.textContent.replace(p.querySelector('strong').textContent, '').trim();
        const phone = value(ps[0]);
        if (!phone) return null;
        return { phone: phone, code: value(ps[1]) };
    }
    /**
     * The single release point for the phone read: clear the in-flight
     * flag and resume the pump (setSendHold(false) is a safe no-op —
     * also on a stopped mirror).
     */
    _releasePhoneFetch() {
        this._phoneFetching = false;
        if (this.panelMirror) {
            this.panelMirror.setSendHold(false);
        }
    }
    /**
     * The share-content pump (driven by the Python coordinator once per
     * manageLayout tick — Browsing.managePanelMirror). While a share is
     * active and the mirror runs, the mirror window shows the share
     * content full-window: the main document's share video carries the
     * share MediaStream as its srcObject, and that object is assigned
     * cross-realm onto the mirror document's #share-video (the same
     * spike-proven transport as the speaker overlay). The re-assign each
     * tick is idempotent. When the share ends, the mirror goes back to
     * the columns and the srcObject is cleared (hideShareVideo). No-op
     * without the mirror (mono, or dual off) — and a not-yet-running or
     * stale mirror is left untouched (the _shareWasActive flag keeps the
     * end-of-share transition armed for when it starts running).
     */
    _syncShareVideo() {
        if (!this.panelMirror) return;
        this._syncRail();
        const sharing = this.screenShareState ? this.screenShareState() : false;
        // Tell the SpeakerMirror whether a share is active: while sharing the
        // overlay is always the thumbnail — 'full' is unavailable (it would
        // cover the shared content) and the key-7 cycle skips it. This also
        // downgrades a pre-share 'full' to 'small' on the share-start edge
        // (setShareActive is idempotent, so this is cheap to call per-tick).
        // Replacing the old per-tick full->small revert, which trapped the
        // cycle (the user could not unpin: 'full' was reverted to 'small'
        // before the next key press).
        if (this.speakerMirror) this.speakerMirror.setShareActive(sharing);
        if (sharing) {
            this._shareWasActive = true;
            const pm = this.panelMirror;
            if (pm.state() !== 'running') return;
            pm.showShareVideo();
            const mv = pm.shareVideo();
            const sv = document.querySelector(this.slideSelector);
            if (mv && sv && sv.srcObject && mv.srcObject !== sv.srcObject) mv.srcObject = sv.srcObject;   // cross-realm
        } else if (this._shareWasActive) {
            this._shareWasActive = false;   // share ended
            this.panelMirror.hideShareVideo();
        }
    }
    panelState() {
        // Visio's side panels (chat, participants, info) carry a data-attr
        // suffixed -closed or -open, and are mutually exclusive: opening one
        // closes the one that was open. The raise-hand button follows another
        // convention, its label naming the available action, so -hand-lower
        // means the hand is currently raised.
        //
        // The meeting tools panel (toggle-tools) is left out: its data-attr is
        // the same whether it is open or closed, so its state cannot be
        // observed this way.
        //
        // Dual screen: while the mirror runs, the mirror COLUMNS are the
        // reported state (stable — the pump cycles the app's mounted panel
        // and it is not the user's state), plus participantsMore for the
        // tablet's paging button. The field is ABSENT without the mirror:
        // its presence is the multi-platform guard for the dedicated
        // participants commands.
        const open = (name) =>
            document.querySelector('[data-attr="controls-' + name + '-open"]') !== null;
        const base = {
            info: open('info'),
            handRaised:
                document.querySelector('[data-attr="controls-hand-lower"]') !== null
        };
        if (this._mirrorRunning()) {
            return Object.assign(base, {
                chat: this.panelMirror.isEnabled('chat'),
                participants: this.panelMirror.isEnabled('participants'),
                participantsMore: this.panelMirror.participantsMore()
            });
        }
        // Mono: the app drives the panels, as always.
        return Object.assign(base, {
            chat: open('chat'),
            participants: open('participants')
        });
    }
    /**
     * The tablet's real on/off for the participants column. While the
     * mirror runs it sets the column directly (instant, from any scroll
     * position). Without it the app panel is opened/closed in the
     * requested direction — a defensive fallback for the rare race where
     * the mirror stops between the page's decision and command execution.
     */
    participantsSet(on) {
        if (this._mirrorRunning()) {
            this.panelMirror.setEnabled('participants', !!on);
            return true;
        }
        const sel = on
            ? 'button[data-attr*="controls-participants-closed"]'
            : 'button[data-attr="controls-participants-open"]';
        const b = document.querySelector(sel);
        if (b) { b.click(); return true; }
        return false;   // already in the requested state
    }
    /**
     * One viewport down on the participants column (the tablet's "scroll
     * down" button). Never closes the column — unlike the key-5 cycle.
     * No-op (false) without the mirror.
     */
    participantsPage() {
        if (!this._mirrorRunning()) return false;
        return this.panelMirror.pageDown();
    }
    interact(key) {
        // 7 is the speaker-video overlay (see below) — the reactions
        // are on 8/9/a/b.
        const reactionKeys = {
            "8": "thumbs-up",
            "9": "red-heart",
            "a": "clapping-hands",
            "b": "face-with-tears-of-joy"
        };
        if (key in reactionKeys)
            this.reaction(reactionKeys[key]);
        if (key == "1")
            document.querySelector('[aria-label*="Ctrl+d"]').click();
        if (key == "2")
            document.querySelector('[aria-label*="Ctrl+e"]').click();
        // While the dual mirror runs, 3/5 toggle the
        // mirror COLUMNS (setEnabled), not the app's open panel — the pump
        // owns the app panel, and a keypress must never close the only open
        // panel (panelOpen false → the frozen coordinator stops the mirror).
        // Without the mirror, the original app toggle is preserved.
        const mirrorRunning =
            this.panelMirror && this.panelMirror.state() === 'running';
        const panelKey = (name) => {
            if (mirrorRunning) {
                if (name === 'participants') {
                    // 5 is a cycle (open -> page down ->
                    // close at the bottom); 3 stays a column toggle.
                    this.panelMirror.pageParticipants();
                } else {
                    this.panelMirror.setEnabled(name, !this.panelMirror.isEnabled(name));
                }
                return;
            }
            const sel = 'button[data-attr*="controls-' + name + '-closed"], button[data-attr*="controls-' + name + '-open"]';
            const b = document.querySelector(sel);
            if (b) b.click();
        };
        if (key == "3" || key == "c")
            panelKey('chat');
        if (key == "4")
            document.querySelector('button[data-attr*="controls-hand-raise"], button[data-attr*="controls-hand-lower"]').click();
        if (key == "5")
            panelKey('participants');
        if (key == "6")
            this.dualScreenOn = !this.dualScreenOn;
        // 7: the speaker-video cycle (non-share: slot -> full -> slot;
        // share: off <-> small), only while the dual mirror runs —
        // no-op otherwise.
        if (key == "7") {
            if (mirrorRunning && this.speakerMirror) {
                this.speakerMirror.cycle();
            }
        }
        if (key == "0")
            document.querySelector('button[data-attr*="controls-info-closed"], button[data-attr*="controls-info-open"]').click();
        if (key == "s" || key == "q") {
            document.querySelector('[data-attr*="controls-screenshare"]').click();

            const interval = setInterval(() => {
                const tile = document.querySelector('[data-lk-source="screen_share"]');
                if (!tile) return;

                const ignoreBtn = [...tile.querySelectorAll('button')]
                    .find(btn => /ignore/i.test(btn.textContent));

                if (ignoreBtn) {
                    clearInterval(interval);
                    ignoreBtn.click();
                }
            }, 200);

            setTimeout(() => clearInterval(interval), 5000);
        }
    }
    async sendChat(message) {
        if (!message || !String(message).trim()) {
            console.error('[\u2717] Empty chat message');
            return false;
        }
        // Suspend the dual-mirror pump for the whole delivery sequence:
        // while a send is in flight the chat view must not be swapped
        // out by the pump (a mid-send remount would drop the send).
        // Released on every exit path by the finally below.
        if (this.panelMirror) {
            this.panelMirror.setSendHold(true);
        }
        try {
            // The chat textarea is only mounted while the chat panel is open.
            const closed = document.querySelector('[data-attr="controls-chat-closed"]');
            if (closed) {
                closed.click();
            }
            let textarea;
            try {
                textarea = await this.waitForElement('textarea', { visible: true }, 5000);
            } catch (e) {
                console.error('[\u2717] Chat textarea not reachable');
                return false;
            }
            // Native setter, so that React registers the new value
            const nativeSetter = Object.getOwnPropertyDescriptor(
                window.HTMLTextAreaElement.prototype,
                'value'
            ).set;
            nativeSetter.call(textarea, message);
            textarea.dispatchEvent(new Event('input', { bubbles: true }));
            // The send button stays disabled until React has re-rendered.
            const sendButton = textarea.parentElement.querySelector('button');
            if (!sendButton) {
                console.error('[\u2717] Chat send button not found');
                return false;
            }
            const start = Date.now();
            while (sendButton.disabled) {
                if (Date.now() - start > 5000) {
                    console.error('[\u2717] Chat send button stayed disabled');
                    return false;
                }
                await new Promise(r => setTimeout(r, 50));
            }
            sendButton.click();
            return true;
        } finally {
            if (this.panelMirror) {
                this.panelMirror.setSendHold(false);
            }
        }
    }
    hasLeft() {
        // Visio redirects to /feedback once the participant is out of the
        // conference, including when it evicts an idle one.
        return window.location.pathname.startsWith('/feedback');
    }
    async leave() {
        console.log('[INFO] Leave the meeting room');
        try {
            document.querySelector('[data-attr*="controls-leave"]').click();
        } catch (e) {
            console.error('[✗] Logout failed:', e);
        }
    }
}

window.Visio = Visio;
window.Browsing = Visio;
