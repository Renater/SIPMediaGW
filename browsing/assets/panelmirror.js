/*
 * PanelMirror — live DOM mirror of the Visio side panel in a second tab.
 *
 * When dual screen is ON and no screen share is active, the side panels
 * (chat, participants) are cloned as columns into a background tab while
 * the main screen reflows to the "panel closed" look. In dual mode the
 * mirror may run with NO panel mounted (BY_DEFAULT arrival — the real app
 * unmounts the <aside> when no panel is open): the columns are then empty
 * until the chat/participants actions enable them. The tab is the future
 * source of the
 * second-screen stream; this phase only extracts and renders.
 *
 * Extraction mechanism (off-screen park, full width):
 *   The <aside> KEEPS its natural width and is moved out of view with the
 *   same transform Visio itself uses to park a closed panel
 *   (translateX(panel + margin)). The video area is re-inset to the app's
 *   native "no panel" inset, so the main screen is pixel-identical to the
 *   closed state. Keeping the panel at full width is deliberate: the chat
 *   message list is a react-aria VIRTUALIZED listbox that renders zero rows
 *   when its width collapses to 0 (measured live: w:0/rows:0 at 2px vs
 *   rows:7 parked), which would make new messages unclonable. Parked, the
 *   virtualizer stays alive and every new message lands in the DOM — and
 *   sendChat keeps working (the textarea stays at its natural size).
 *
 * The mirror tab loads the real public CSS via <link> tags discovered from
 * the meeting page at start() time (hash-named files change on Visio
 * deploys, so they are never hard-coded; file:// sheets — the IVR — are
 * skipped). The tab is opened once with window.open and reused; there is
 * no Python fallback (popup blocking is disabled in the production Chrome
 * args). If window.open fails, start() returns false and the mirror stays
 * suspended — no partial state.
 *
 * Usage:
 *   const pm = new PanelMirror('.lk-video-conference aside');
 *   if (pm.start()) pm.applyExtraction(true);
 *   ...
 *   pm.stop();
 */
class PanelMirror {
    constructor(selector, options = {}) {
        this.selector = selector;
        this.windowName = options.windowName || 'panel-mirror';
        this.width = options.width || 400;
        this.height = options.height || 780;
        // Stream-mode flag: kept for API compatibility — the dual layout
        // is now always fluid, so fill no longer changes the CSS.
        this.fill = !!options.fill;
        this.debounceMs = options.debounceMs || 120;
        // Dual mode: when `panels` is given, the mirror shows one column per
        // panel (chat | participants) and a pump keeps each fresh (see the
        // dual-panel design). Without it, the class behaves exactly as the
        // original single-column mirror.
        this.panels = options.panels || null;
        this.pumpMs = options.pumpMs || 1000;
        this.staleGraceMs = options.staleGraceMs || 300;
        this._sendHold = false;
        this._participantsScroll = 0;
        this._lastOpen = null;
        this._staleGrace = null;
        this._pumpTimer = null;
        this._enabled = {};
        this._enabledSynced = false;
        if (this.panels) {
            if (!options.width) this.width = 740;   // 2 panel columns + the rail + padding (fluid)
            for (const p of this.panels) this._enabled[p.name] = false;
        }
        // The opener is injectable so tests can simulate a blocked popup;
        // production always uses window.open.
        this.opener = options.opener || (() =>
            window.open('about:blank', this.windowName,
                        'width=' + this.width + ',height=' + this.height));

        this._tab = null;
        this._source = null;
        this._stale = false;
        this._state = 'idle';
    }

    /**
     * Staleness self-check: the parent observer cannot fire if the WHOLE
     * container remounts (LiveKit drift) — its target is detached with it.
     * So state()/isStale() verify the source is still connected.
     */
    _selfCheckStale() {
        if (this._stale) return;
        // Dead mirror tab (user closed it): the coordinator only sees
        // state()/isStale() on its next tick, so report stale immediately —
        // no grace, there is nothing to remount. The pump halts on the same
        // detection; start() reopens a fresh tab on the coordinator's next
        // tick (the named tab is gone, so window.open yields a new one).
        if (this._tab && this._tab.closed) {
            this._markStale();
            return;
        }
        if (!this._source || this._source.isConnected) return;
        // Source detached: give a remount-style swap (the app replacing the
        // <aside>, measured 64-73 ms) a grace window before going stale.
        this._beginStaleGrace();
    }

    /**
     * Stale grace: a source panel that disappears and reappears within
     * staleGraceMs (a remount-style swap) is a silent re-attach; a truly
     * closed panel only goes stale once the grace expires. Idempotent —
     * repeated calls while the grace is pending are no-ops.
     */
    _beginStaleGrace() {
        if (this._stale || this._staleGrace) return;
        this._staleGrace = setTimeout(() => {
            this._staleGrace = null;
            this._markStale();
        }, this.staleGraceMs);
    }

    /**
     * The single stale transition, shared by the grace expiry and the
     * dead-tab detection. Also halts the pump (a stale mirror must not
     * keep clicking panels the coordinator believes are mirrored).
     */
    _markStale() {
        this._stale = true;
        this._stopPump();
        // The pump is dead: the main screen's icons may go back to their
        // normal (open-panel highlighted) look.
        this._freezeIcons(false);
        // Clear anything pending so a later transition cannot double-run.
        if (this._staleGrace) { clearTimeout(this._staleGrace); this._staleGrace = null; }
        if (this._pushTimer) { clearTimeout(this._pushTimer); this._pushTimer = null; }
        if (this._contentObserver) { this._contentObserver.disconnect(); this._contentObserver = null; }
        this._showPlaceholder();
        console.warn('[PanelMirror] stale — mirror out of sync');
    }

    state() {
        this._selfCheckStale();
        if (this._stale) return 'stale';
        return this._state;
    }

    isStale() {
        this._selfCheckStale();
        return this._stale;
    }

    isEnabled(name) { return !!this._enabled[name]; }

    /**
     * Toggle a mirror column on/off. Disabling empties the column
     * completely and the enabled-aware _push keeps it empty while the panel
     * stays mounted. Enabling a column whose panel is ALREADY mounted
     * refreshes it now (no content change is pending, so schedule a push);
     * enabling one whose panel is not mounted just arms the column — the
     * pump mounts it on its next tick.
     */
    setEnabled(name, on) {
        if (name in this._enabled) this._enabled[name] = !!on;
        const host = this._host(name);
        if (!host) return;
        if (!on) { host.innerHTML = ''; return; }
        // any enable path (cycle action, E2E, tests) starts at the top
        if (name === 'participants') this._participantsScroll = 0;
        const p = this.panels && this.panels.find(x => x.name === name);
        if (p && p.isOpen()) this._schedulePush();
    }

    /** The mirror document, null when the tab is unusable. */
    _doc() {
        return this._tab && !this._tab.closed ? this._tab.document : null;
    }

    /**
     * The rail's speaker slot (#rail-speaker) element, or null when the
     * tab is unusable — SpeakerMirror renders the live speaker into its
     * #slot-* DOM (video, name chip, placeholder).
     */
    speakerSlot() {
        const doc = this._doc();
        return doc ? doc.getElementById('rail-speaker') : null;
    }

    /**
     * Render the rail's info card (#rail-info) from
     * info = {name, web, sip, phone, code, labels} with
     * labels = {meeting, web, sip, phone, code} (all strings).
     * An empty web hides its label+value pair; an empty phone hides the
     * whole phone row; a phone without a code hides the code line.
     * setRailInfo(null) hides the card. The card structure is rebuilt
     * from the template on each call (idempotent) and every value is
     * assigned via textContent only.
     */
    setRailInfo(info) {
        const doc = this._doc();
        const card = doc ? doc.getElementById('rail-info') : null;
        if (!card) return;
        if (!info) { card.hidden = true; return; }
        card.hidden = false;
        card.innerHTML =
            '<div class="ri-label" id="ri-label-meeting"></div>' +
            '<div class="ri-value" id="ri-name"></div>' +
            '<div id="ri-web-row">' +
            '<div class="ri-label" id="ri-label-web"></div>' +
            '<div class="ri-value mono" id="ri-web"></div></div>' +
            '<div class="ri-label" id="ri-label-sip"></div>' +
            '<div class="ri-value mono" id="ri-sip"></div>' +
            '<div id="ri-phone-row">' +
            '<div class="ri-label" id="ri-label-phone"></div>' +
            '<div class="ri-value mono" id="ri-phone"></div>' +
            '<div class="ri-value mono" id="ri-code"></div></div>';
        const L = info.labels || {};
        doc.getElementById('ri-label-meeting').textContent = L.meeting;
        doc.getElementById('ri-name').textContent = info.name;
        if (info.web) {
            doc.getElementById('ri-label-web').textContent = L.web;
            doc.getElementById('ri-web').textContent = info.web;
        } else {
            doc.getElementById('ri-web-row').style.display = 'none';
        }
        doc.getElementById('ri-label-sip').textContent = L.sip;
        doc.getElementById('ri-sip').textContent = info.sip;
        if (info.phone) {
            doc.getElementById('ri-label-phone').textContent = L.phone;
            doc.getElementById('ri-phone').textContent = info.phone;
            if (info.code) {
                doc.getElementById('ri-code').textContent = L.code + ' : ' + info.code;
            } else {
                doc.getElementById('ri-code').style.display = 'none';
            }
        } else {
            doc.getElementById('ri-phone-row').style.display = 'none';
        }
    }

    /**
     * Render the rail's QR card (#rail-qr) from
     * qr = {imgB64, code, host, labels} with labels = {title, code}.
     * The image src is a data URL (base64 — no HTML). setQr(null) hides
     * the card.
     */
    setQr(qr) {
        const doc = this._doc();
        const card = doc ? doc.getElementById('rail-qr') : null;
        if (!card) return;
        if (!qr) { card.hidden = true; return; }
        card.hidden = false;
        card.innerHTML =
            '<img id="qr-img" alt="">' +
            '<div>' +
            '<div class="qr-title" id="qr-title"></div>' +
            '<div class="qr-code"><span id="qr-code-label"></span> <b id="qr-code"></b></div>' +
            '<div class="qr-host" id="qr-host"></div></div>';
        const L = qr.labels || {};
        doc.getElementById('qr-img').src = 'data:image/png;base64,' + qr.imgB64;
        doc.getElementById('qr-title').textContent = L.title;
        doc.getElementById('qr-code-label').textContent = L.code;
        doc.getElementById('qr-code').textContent = qr.code;
        doc.getElementById('qr-host').textContent = qr.host;
    }

    /**
     * Render the rail's DTMF card (#rail-dtmf) from d = {img, label}
     * (img = data URL). setDtmf(null) hides the card.
     */
    setDtmf(d) {
        const doc = this._doc();
        const card = doc ? doc.getElementById('rail-dtmf') : null;
        if (!card) return;
        if (!d) { card.hidden = true; return; }
        card.hidden = false;
        card.innerHTML =
            '<div class="dtmf-title" id="dtmf-title"></div>' +
            '<img id="dtmf-img" alt="">';
        doc.getElementById('dtmf-title').textContent = d.label;
        doc.getElementById('dtmf-img').src = d.img;
    }

    /** The mirror tab's column element, null when the tab is unusable. */
    _host(name) {
        return this._tab && !this._tab.closed
            ? this._tab.document.getElementById('mirror-' + name) : null;
    }

    /**
     * The column's effective scroller: the clone itself, or — when the
     * app's panel keeps its own inner scroll container (the list's div,
     * sized by the app's layout) — the first descendant that actually
     * overflows. The clone is forced to the column's height, so a panel
     * with an inner flex scroller overflows THERE, not on the clone
     * (measured live: clone sh==ch==702, inner .ov-y_scroll sh 1050 /
     * ch 642 — scrolling the clone was a no-op that read as "at the
     * bottom").
     */
    _scroller(name) {
        const host = this._host(name);
        if (!host) return null;
        const clone = host.firstElementChild;
        if (!clone) return null;
        if (clone.scrollHeight > clone.clientHeight + 1) return clone;
        for (const e of clone.querySelectorAll('*')) {
            const of = getComputedStyle(e).overflowY;
            if ((of === 'auto' || of === 'scroll') &&
                e.scrollHeight > e.clientHeight + 1)
                return e;
        }
        return clone;
    }

    /** The mirror tab's window, null when the tab is unusable. */
    tab() {
        return this._tab && !this._tab.closed ? this._tab : null;
    }

    /** The mirror document's share <video> element, or null when the tab is unusable. */
    shareVideo() {
        return this._tab && !this._tab.closed
            ? this._tab.document.getElementById('share-video') : null;
    }
    /** During a share: hide the chat/participants columns, show the share video. */
    showShareVideo() {
        if (!this._tab || this._tab.closed) return;
        this._tab.document.body.classList.add('sharing');
    }
    /** End of share: show the columns, hide the share video. */
    hideShareVideo() {
        if (!this._tab || this._tab.closed) return;
        this._tab.document.body.classList.remove('sharing');
        const v = this.shareVideo();
        if (v) v.srcObject = null;
    }

    /**
     * True while the participants column is enabled AND content remains
     * below the current viewport — the tablet's "scroll down" button
     * shows exactly when this is true. False for a disabled column, an
     * empty column, or a list that fits one page.
     */
    participantsMore() {
        if (!this.isEnabled('participants')) return false;
        const scroller = this._scroller('participants');
        if (!scroller) return false;
        return scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 1;
    }

    /**
     * Scroll the participants column one viewport down (clamped to the
     * bottom). No-op (returns false) when the column is disabled, has no
     * content yet, or is already at the bottom. Never closes the column —
     * closing is the key-5 cycle's job, not the scroll button's. The new
     * position is stored in _participantsScroll so _push re-applies it on
     * the fresh clone.
     */
    pageDown() {
        if (!this.isEnabled('participants')) return false;
        const scroller = this._scroller('participants');
        if (!scroller) return false;
        if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1) return false;
        const next = Math.min(scroller.scrollTop + scroller.clientHeight,
                              scroller.scrollHeight - scroller.clientHeight);
        this._participantsScroll = next;   // re-applied by _push on the fresh clone
        scroller.scrollTop = next;
        return true;
    }

    /**
     * The participants action in dual mode is a CYCLE on
     * the column — open at top, one viewport down per press, close at the
     * bottom. No scroll-up: reopening starts at the top (setEnabled resets
     * the stored target). A press before the column has content is a no-op:
     * an empty column (placeholder text only) is not "at the bottom" —
     * guards a fast double-tap.
     */
    pageParticipants() {
        const host = this._host('participants');
        if (!host) return;
        if (!this._enabled['participants']) {
            this.setEnabled('participants', true);
            return;
        }
        const scroller = this._scroller('participants');
        if (!scroller) return;   // no content pushed yet
        if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1) {
            this.setEnabled('participants', false);   // cycle: close at the bottom
            return;
        }
        this.pageDown();
    }

    /**
     * Open (or reuse) the mirror tab, build its document, install the sync
     * observers and push the current panel. Returns false — and leaves no
     * trace — when the tab cannot be opened or is unusable. A tab that was
     * navigated away is reused: only its document is rebuilt.
     */
    start() {
        const source = document.querySelector(this.selector);
        if (!source && !this.panels) {
            console.error('[PanelMirror] source panel not found: ' + this.selector);
            return false;
        }
        // Dual mode may start with NO panel mounted (BY_DEFAULT arrival —
        // the real app fully unmounts the <aside> when no panel is open):
        // the mirror document is built with the fixed panel width, there is
        // no content observer, and a container watch re-attaches when the
        // app mounts a panel (or the pump opens one for an enabled column).
        // Nothing is forced open in the main window.
        let tab = this._tab;
        if (!tab || tab.closed) {
            tab = this.opener();
            if (!tab) {
                console.error('[PanelMirror] window.open returned null — mirror suspended');
                return false;
            }
        }
        // Rebuild when the tab was navigated away (the host div is gone).
        // Short-circuits when this._tab is null so a proxy whose document
        // access throws is only touched inside the guarded block below.
        const needsBuild = !this._tab ||
            !tab.document.getElementById('panel-mirror-host');
        try {
            if (needsBuild) {
                this._buildDocument(tab, source);
            }
        } catch (e) {
            // A blocked-popup proxy throws on document access: close the tab
            // and leave no partial state — the next tick retries. The pump
            // and observers from a prior successful start() are disarmed
            // here, not left armed with _state='idle'.
            console.error('[PanelMirror] mirror tab unusable — suspended: ' + e);
            this._disconnectObservers();
            try { tab.close(); } catch (e2) { /* already gone */ }
            this._tab = null;
            this._source = null;
            this._stale = false;
            this._state = 'idle';
            return false;
        }
        if (needsBuild) {
            this._disconnectObservers();
            this._installObservers(source);
        }
        this._tab = tab;
        this._source = source;
        this._stale = false;
        if (this.panels && !this._enabledSynced) {
            // First start, dual mode (panels.length > 1): both columns are
            // enabled by default — intrinsic to dual-screen mode,
            // regardless of the main window's state (a BY_DEFAULT arrival
            // has no panel mounted, yet the second screen still shows
            // chat + participants). The pump then keeps both columns live
            // (it flips the mounted panel); the user can still close a
            // column via key 3/5 or the tablet. A single-panel `panels`
            // config keeps the old behavior (the open panel's column only).
            // Once per instance: 3/5 toggles and stale restarts must not
            // re-sync (the coordinator reuses the same instance).
            for (const p of this.panels) this._enabled[p.name] = p.isOpen() || this.panels.length > 1;
            this._enabledSynced = true;
        }
        this._push();
        this._state = 'running';
        if (this.panels) this._freezeIcons(true);
        this._startPump();   // dual mode only (no-ops without `panels`)
        return true;
    }

    /**
     * Icon freeze (dual mode): the pump flips which panel the APP has
     * mounted every ~2 s, and the app highlights the open panel's
     * control-bar icon with a 0.2 s background fade — at 1 Hz that reads
     * on the main screen as two icons blinking alternately. While the
     * dual mirror runs, force both icons to the closed (unselected)
     * look so the main screen stays visually still; the open/closed
     * STATE (data-attr, aria-*) is untouched, and the normal highlight
     * returns on stop() / after a stale transition.
     */
    _freezeIcons(on) {
        const id = 'panel-icon-freeze';
        let style = document.getElementById(id);
        if (on && !style) {
            style = document.createElement('style');
            style.id = id;
            style.textContent =
                'button[data-attr^="controls-chat-"],' +
                'button[data-attr^="controls-participants-"]{' +
                ' background-color: rgba(179,179,231,0.075) !important;' +
                ' color: #ffffff !important;}';
            document.head.appendChild(style);
        } else if (!on && style) {
            style.remove();
        }
    }

    /** Close the tab, disconnect observers, remove the extraction style. Idempotent. */
    stop() {
        this._disconnectObservers();
        this.applyExtraction(false);
        this._freezeIcons(false);
        if (this._tab && !this._tab.closed) {
            try { this._tab.close(); } catch (e) { /* already gone */ }
        }
        this._tab = null;
        this._source = null;
        this._stale = false;
        this._state = 'idle';
    }

    /**
     * Reflow the main screen to the "panel closed" look by parking the
     * <aside> off-screen (full width, Visio's own closed-panel transform)
     * and re-insetting the video area to the native "no panel" inset.
     * The panel stays mounted at full size so React — including the chat
     * listbox virtualizer — keeps updating it; it remains the live source
     * for the mirror.
     */
    applyExtraction(on) {
        const id = 'panel-extraction-style';
        let style = document.getElementById(id);
        if (on && !style) {
            style = document.createElement('style');
            style.id = id;
            style.textContent =
                '.lk-video-conference > div:first-child{' +
                ' left: var(--lk-grid-gap) !important;' +
                ' right: var(--lk-grid-gap) !important;}' +
                '.lk-video-conference aside{' +
                ' transform: translateX(calc(var(--sizes-room-side-panel)' +
                ' + var(--sizes-room-side-panel-margin))) !important;}';
            document.head.appendChild(style);
        } else if (!on && style) {
            style.remove();
        }
    }

    _buildDocument(tab, source) {
        // Discover the meeting page's stylesheets at setup time.
        const links = [...document.querySelectorAll('link[rel=stylesheet]')]
            .map(l => l.getAttribute('href'))
            .filter(href => href && !href.startsWith('file://'));
        // A dual mirror can start with no <aside> mounted (BY_DEFAULT
        // arrival) — fall back to the app's fixed side-panel width.
        const panelWidth = (source && source.offsetWidth) || 360;
        const doc = tab.document;
        // The clone's root IS the panel element; force it in-flow so the
        // app's absolute meeting position (measured live: the clone sat at
        // x:896 in the 1280px mirror window) does not strand the content.
        // The rule must target the clone directly — the clone has no
        // .lk-video-conference ancestor, so a descendant selector built
        // from this.selector would never match. The clone also fills the
        // FULL column height so the panel background aligns top and bottom
        // with the rail: height (not min-height) so the clone IS the
        // scroll container — content taller than the clone scrolls the
        // clone (not the column), which is what lets the sticky header
        // below pin at the clone's top.
        // overflow-y:auto stops the first child's top margin from
        // collapsing through the clone (it has no top padding/border) —
        // an escaped margin would sit above the 100% fill and make the
        // column overflow by the margin, showing a spurious scrollbar
        // (measured in the fixture: 19.9px h1 margin -> 20px overflow
        // -> a 15px scrollbar).
        // The sticky rule pins the panel's header div — the first <div>
        // child of the clone (the visually-hidden <span> escape hint
        // before it is a different element type) — at the top of the
        // clone's scrollable area: z-index:1 keeps it above the scrolling
        // content, background-color:inherit gives it the panel's
        // background so content scrolling behind it is covered.
        const placement = this.panels
            // margin:0 — the app's panel carries its absolute-positioning
            // margins (measured live: margin-top 24px), which would strand
            // a dark (#111) strip above the clone inside the column.
            ? '.mirror-col > *{position:static !important;margin:0 !important;width:100% !important;height:100% !important;overflow-y:auto !important;}' +
              '.mirror-col > * > div:first-of-type{position:sticky !important;top:0 !important;z-index:1 !important;background-color:inherit !important;}'
            : '#panel-mirror-host > *{position:static !important;}';
        // The right rail (dual mode only): the speaker slot is live —
        // SpeakerMirror renders the live speaker into its #slot-* DOM; the
        // info/QR/DTMF cards are set by setRailInfo/setQr/setDtmf (wired
        // from visio.js) and start hidden. Card values follow the cockpit
        // mockup.
        const rail =
            '.rail-card{background:#fff;border-radius:6px;color:#1B1B24;padding:10px 13px;box-sizing:border-box;}' +
            '.rail-card[hidden]{display:none !important;}' +
            '#rail-speaker{flex:1;background:#E3E7EC;position:relative;overflow:hidden;}' +
            '#slot-video{position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:#000;}' +
            '#slot-name{position:absolute;bottom:0;left:0;right:0;background:rgba(0,0,0,0.6);color:#fff;font-size:13px;padding:4px 10px;}' +
            '#slot-placeholder{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;color:#5A607A;font-weight:600;font-size:13px;}' +
            '#rail-speaker.speaking #slot-placeholder{display:none;}' +
            '#rail-speaker.nospeaker #slot-video{visibility:hidden;}' +
            '#rail-speaker.nameonly #slot-video{visibility:hidden;}' +
            '#rail-speaker.nameonly #slot-name{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);padding:6px 14px;border-radius:4px;}' +
            '.ri-label{font-size:11px;font-weight:700;color:#2B2E73;margin-top:8px;}' +
            '.ri-value{font-size:12px;margin-top:1px;word-break:break-all;}' +
            '.ri-value.mono{font-family:Consolas,"DejaVu Sans Mono",monospace;font-size:11px;}' +
            '#rail-qr{display:flex;align-items:center;gap:12px;}' +
            '#qr-img{width:84px;height:84px;flex:0 0 auto;}' +
            '.qr-title{font-size:13px;font-weight:700;color:#2B2E73;}' +
            '.qr-code{font-size:12px;}' +
            '.qr-code b{letter-spacing:1px;}' +
            '.qr-host{font-size:11px;color:#2B2E73;}' +
            '.dtmf-title{font-size:13px;font-weight:700;color:#2B2E73;margin-bottom:6px;}' +
            '#dtmf-img{width:100%;display:block;}';
        const layout = this.panels
            // The dual layout is always fluid: the two panel columns share
            // the window with the rail (the mirror window may be fullscreen
            // — the x11grab source — so fixed widths would leave dead space).
            ? '#panel-mirror-host{display:flex;gap:8px;padding:8px;width:100%;height:100%;background:#000;box-sizing:border-box;}' +
              '.mirror-col{flex:1;min-width:0;height:100%;overflow-y:auto;background:#111;border-radius:8px;}' +
              '#mirror-rail{width:26%;min-width:220px;max-width:320px;display:flex;flex-direction:column;gap:8px;}' +
              rail
            : '#panel-mirror-host{width:' + panelWidth + 'px;height:100%;overflow-y:auto;}';
        // Share mode: during a screen share the window shows the share
        // content full-window instead of the columns. The video is hidden
        // by default and shown by the body.sharing class (toggled by
        // showShareVideo/hideShareVideo); its srcObject is assigned
        // cross-realm from the main document's share video (visio.js).
        // z-index 1 keeps it BELOW the speaker overlay (z-index 9999).
        const share = '#share-video{display:none;position:fixed;inset:0;width:100%;height:100%;' +
                      'object-fit:contain;background:#000;z-index:1;}' +
                      'body.sharing #share-video{display:block;}' +
                      'body.sharing #panel-mirror-host{display:none;}';
        // The rail's static markup: the speaker slot (empty until
        // SpeakerMirror renders into it) and the three data cards (empty
        // and hidden until their setters run).
        const railHtml =
            '<div id="mirror-rail">' +
            '<div class="rail-card" id="rail-speaker">' +
            '<video id="slot-video" autoplay muted playsinline></video>' +
            '<div id="slot-name"></div>' +
            '<div id="slot-placeholder">' +
            '<svg width="38" height="38" viewBox="0 0 24 24">' +
            '<circle cx="12" cy="8" r="4.5" fill="none" stroke="#9AA0B8" stroke-width="1.6"/>' +
            '<path d="M4 20c0-4.4 3.6-7 8-7s8 2.6 8 7" fill="none" stroke="#9AA0B8" stroke-width="1.6"/>' +
            '</svg>' +
            '<span>no active speaker</span></div>' +
            '</div>' +
            '<div class="rail-card" id="rail-info" hidden></div>' +
            '<div class="rail-card" id="rail-qr" hidden></div>' +
            '<div class="rail-card" id="rail-dtmf" hidden></div>' +
            '</div>';
        const body = (this.panels
            ? '<div id="panel-mirror-host">' +
              '<div class="mirror-col" id="mirror-chat"></div>' +
              '<div class="mirror-col" id="mirror-participants"></div>' +
              railHtml +
              '</div>'
            : '<div id="panel-mirror-host"></div>') +
            '<video id="share-video" autoplay muted playsinline></video>';
        doc.open();
        doc.write(
            '<!doctype html><html><head><meta charset="utf-8">' +
            links.map(href => '<link rel="stylesheet" href="' + href + '">').join('') +
            '<style>html,body{margin:0;height:100%;background:#000;}' +
            layout + placement + share +
            '</style>' +
            '</head><body>' + body + '</body></html>'
        );
        doc.close();
        // The title 'gw-mirror' is the mirror window's IDENTIFIER: the CDP
        // keeper (commit 1) / W3C manager (commit 2) and the E2E probe all
        // find the mirror window by this title. doc.open() above replaces
        // the document and wipes any title set earlier, so the title is set
        // here, after doc.close(): the build is synchronous, so this is
        // still before the window maps.
        tab.document.title = 'gw-mirror';
    }

    _installObservers(source) {
        // Content sync: any change inside the panel re-pushes the clone.
        // No source (a dual mirror started with no panel mounted) has
        // nothing to watch yet — the container watch below creates one.
        if (source) {
            this._contentObserver = new MutationObserver(() => this._schedulePush());
            this._contentObserver.observe(source, {
                childList: true, subtree: true, characterData: true
            });
        }
        // Staleness + panel swap: the app fully unmounts the <aside> when a
        // panel closes, and swaps it when the user switches panels
        // (chat <-> participants). Watching the parent (not the panel)
        // catches both. With no source, watch the container instead — a
        // panel-less mirror is legitimate (BY_DEFAULT), so only a source
        // that WAS attached can go stale.
        this._parentObserver = new MutationObserver(() => {
            const now = document.querySelector(this.selector);
            if (!now) {
                // The panel may come back within the grace window (a
                // remount-style swap) — do not go stale immediately. A
                // mirror that never had a source stays running.
                if (this._source) this._beginStaleGrace();
            } else if (now !== this._source) {
                // A different panel element took its place: re-attach and
                // keep the same tab (spec: the tab is reused across panel
                // switches, not reopened). A pending grace is exactly this
                // case — clear it so the swap is silent.
                if (this._staleGrace) { clearTimeout(this._staleGrace); this._staleGrace = null; }
                this._source = now;
                this._stale = false;
                // Explicit disconnect: observe() would drop the old target
                // anyway, but the intent (one target at a time) must be
                // visible — and it guards against a future observer that
                // accumulates targets. _markStale may have nulled the
                // content observer (dead-tab path) — recreate it then.
                if (!this._contentObserver) {
                    this._contentObserver = new MutationObserver(() => this._schedulePush());
                } else {
                    this._contentObserver.disconnect();
                }
                this._contentObserver.observe(now, {
                    childList: true, subtree: true, characterData: true
                });
                this._state = 'running';
                this._push();
            }
        });
        // The panel's parent — or the container (the selector's first
        // component) when no panel is mounted yet.
        const watched = source
            ? source.parentElement
            : document.querySelector(this.selector.split(' ')[0]);
        if (watched) {
            this._parentObserver.observe(watched, { childList: true });
        }
    }

    /**
     * Suspend / resume the panel pump. setSendHold(true) is set by
     * visio.js sendChat() around its whole delivery sequence: while a
     * send is in flight the pump must not flip panels (the chat view
     * being remounted mid-send would drop the send). Safe to call on a
     * single-mode mirror — _pumpTick is never installed without panels.
     */
    setSendHold(on) {
        this._sendHold = !!on;
    }

    /**
     * Panel pump (dual mode): the app mounts only ONE side panel at a time,
     * so the two mirror columns cannot both be live. This timer flips which
     * panel is mounted every pumpMs; each ENABLED column is therefore live
     * half the time and at most ~2 ticks stale (invariant while at least
     * one column is enabled). The pump only ever clicks a panel's OPEN
     * button (controls-<name>-closed), so it can never close a panel — and
     * it does nothing at all when no column is enabled (nothing mounted,
     * nothing to cycle).
     */
    _startPump() {
        if (!this.panels || this._pumpTimer) return;
        this._pumpTimer = setInterval(() => this._pumpTick(), this.pumpMs);
    }

    _stopPump() {
        if (this._pumpTimer) { clearInterval(this._pumpTimer); this._pumpTimer = null; }
    }

    _pumpTick() {
        if (this._sendHold) return;   // a sendChat is in flight (see setSendHold)
        if (this._state !== 'running' || !this._tab) return;
        if (this._tab.closed) {       // dead tab: halt within one tick
            this._stopPump();
            this._markStale();
            return;
        }
        const enabled = this.panels.filter(p => this._enabled[p.name]);
        const open = this.panels.find(p => p.isOpen());
        if (enabled.length === 0) {
            // Nothing enabled: do nothing — keep any mounted panel as-is,
            // never open one, never cycle. A panel-less mirror is
            // legitimate (BY_DEFAULT arrival); the coordinator no longer
            // needs a mounted panel to keep the tab alive.
            if (open) this._lastOpen = open.name;
            return;
        }
        if (!open) {
            // No panel mounted: mount the first enabled one.
            const btn = document.querySelector(enabled[0].openBtn);
            if (btn) btn.click();
            this._lastOpen = enabled[0].name;
            return;
        }
        if (!this._enabled[open.name]) {
            // The mounted panel was just disabled: switch to the first enabled.
            const btn = document.querySelector(enabled[0].openBtn);
            if (btn) btn.click();
            this._lastOpen = enabled[0].name;
            return;
        }
        // The open panel is enabled: cycle to the next enabled one only when
        // more than one is enabled and we've already spent a tick on this one.
        if (enabled.length > 1 && open.name === this._lastOpen) {
            const next = enabled.find(p => p.name !== open.name);
            const btn = document.querySelector(next.openBtn);
            if (btn) btn.click();     // openBtn only ever OPENS
        }
        this._lastOpen = open.name;
    }

    _disconnectObservers() {
        this._stopPump();
        if (this._staleGrace) { clearTimeout(this._staleGrace); this._staleGrace = null; }
        if (this._contentObserver) { this._contentObserver.disconnect(); this._contentObserver = null; }
        if (this._parentObserver) { this._parentObserver.disconnect(); this._parentObserver = null; }
        if (this._pushTimer) { clearTimeout(this._pushTimer); this._pushTimer = null; }
    }

    _schedulePush() {
        if (this._pushTimer) clearTimeout(this._pushTimer);
        this._pushTimer = setTimeout(() => { this._pushTimer = null; this._push(); }, this.debounceMs);
    }

    _push() {
        if (!this._tab || this._tab.closed) return;
        const source = document.querySelector(this.selector);
        if (!source) return;
        const doc = this._tab.document;
        if (this.panels) {
            // Route the clone to the column of the OPEN panel — but only if
            // that column is enabled. A disabled column stays completely
            // empty even while its panel is still mounted (the pump keeps a
            // panel mounted to keep the tab alive; it must not leak into a
            // column the user turned off).
            const open = this.panels.find(p => p.isOpen());
            if (!open || !this._enabled[open.name]) return;
            const host = doc.getElementById('mirror-' + open.name);
            if (!host) return;
            host.innerHTML = '';
            host.appendChild(source.cloneNode(true));
            if (open.name === 'chat') this._scrollChatToBottom(host);
            if (open.name === 'participants') {
                // re-apply the participants-cycle position (the fresh clone
                // reset scrollTop to 0), clamped to the new content height
                const scroller = this._scroller('participants');
                if (scroller) {
                    const max = scroller.scrollHeight - scroller.clientHeight;
                    scroller.scrollTop = Math.max(0, Math.min(this._participantsScroll, max));
                }
            }
        } else {
            const host = doc.getElementById('panel-mirror-host');
            if (!host) return;
            host.innerHTML = '';
            host.appendChild(source.cloneNode(true));
        }
    }

    /**
     * The mirror's chat column is always at the
     * bottom — the latest messages must be in view. Called after each push
     * that filled the chat column: every scrollable element inside it
     * (the app's listbox in the real meeting, the column as fallback) is
     * snapped to the bottom. Instant (no smooth): the tab may be streamed.
     */
    _scrollChatToBottom(host) {
        const els = [host, ...host.querySelectorAll('*')];
        for (const e of els) {
            if (e.scrollHeight > e.clientHeight) e.scrollTop = e.scrollHeight;
        }
    }

    _showPlaceholder() {
        if (!this._tab || this._tab.closed) return;
        const doc = this._tab.document;
        if (this.panels) {
            for (const p of this.panels) {
                const host = doc.getElementById('mirror-' + p.name);
                if (!host) continue;
                if (this._enabled[p.name]) {
                    host.innerHTML = ''; host.textContent = 'Panel closed';
                } else {
                    host.innerHTML = '';   // a disabled column stays empty
                }
            }
        } else {
            const host = doc.getElementById('panel-mirror-host');
            if (!host) return;
            host.innerHTML = '';
            host.textContent = 'Panel closed';
        }
    }
}

window.PanelMirror = PanelMirror;

