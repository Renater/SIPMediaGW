/**
 * LevelDetector — pure anti-flap selection of the active speaker from a
 * map of per-participant audio levels (RMS).
 *
 * This is STATE-MACHINE ONLY: no DOM, no AudioContext, no timers, no wall
 * clock. The caller drives it with `update(tNowMs, levels)` — `levels` is
 * a `{ [key]: rms }` map (arbitrary string keys; the keys are participant
 * identities, never a fixed set) and `tNowMs` is a synthetic timestamp the
 * caller controls — and reads the winner via `current()`. It is fully
 * deterministic and key-agnostic.
 *
 * The rule (hysteresis + sustained lead, anti-flap):
 *   - The active speaker is adopted IMMEDIATELY when no one is current and
 *     a participant is clearly speaking (RMS >= absThr) — a solo speaker
 *     is taken on the first tick (no sustainment wait for the initial
 *     grab; takeMs governs CHALLENGERS only).
 *   - While the active speaker is set, a challenger takes over only if it
 *     leads the current by `margin`x for a sustained `takeMs` window. A
 *     single loud sample never flips; a near-equal overlap (below margin)
 *     keeps the current speaker (the anti-flap guarantee).
 *   - If the active speaker's level drops below absThr for a gap >= dropMs
 *     it is cleared to null; a later speaker is then re-adopted through the
 *     same immediate initial-grab rule.
 *
 * A candidate absent from a given `levels` map is treated as level 0 for
 * that tick (it went silent), not as "unchanged".
 */
class LevelDetector {
    constructor(opts) {
        opts = opts || {};
        this.takeMs = opts.takeMs !== undefined ? opts.takeMs : 500;
        this.margin = opts.margin !== undefined ? opts.margin : 1.5;
        this.absThr = opts.absThr !== undefined ? opts.absThr : 0.01;
        this.dropMs = opts.dropMs !== undefined ? opts.dropMs : 1500;
        this._current = null;        // active speaker key | null
        this._challenger = null;     // key currently accumulating a margin-lead
        this._challengerSince = null; // ms the challenger's margin-lead began
        this._silentSince = null;    // ms the current speaker fell below absThr
    }

    /** The currently selected key, or null. */
    current() {
        return this._current;
    }

    /**
     * Advance the state machine one tick.
     * @param {number} tNowMs synthetic timestamp (ms) the caller controls.
     * @param {Object.<string, number>} levels { [key]: rms } — a key absent
     *     here is level 0 for this tick.
     */
    update(tNowMs, levels) {
        // 1. The loudest clearly-speaking participant (ties: seen first).
        let top = null;
        let topLevel = 0;
        for (const key in levels) {
            const lv = levels[key];
            if (lv >= this.absThr && lv > topLevel) {
                topLevel = lv;
                top = key;
            }
        }

        // 2. Silence-clear (checked first): the current speaker dropped
        //    below the floor for a gap >= dropMs -> clear to null.
        if (this._current !== null) {
            const curLv = levels[this._current] || 0;
            if (curLv < this.absThr) {
                if (this._silentSince === null) this._silentSince = tNowMs;
                if (tNowMs - this._silentSince >= this.dropMs) {
                    this._current = null;
                    this._silentSince = null;
                    this._challenger = null;
                    this._challengerSince = null;
                }
            } else {
                this._silentSince = null;
            }
        }

        // 3. Challenger: only while the current is set and the leader is a
        //    DIFFERENT key. It must lead the current by margin x for a
        //    sustained takeMs window to take over.
        if (this._current !== null && top !== null && top !== this._current) {
            const curLv = levels[this._current] || 0;
            const floor = curLv > this.absThr ? curLv : this.absThr;
            const leads = topLevel >= this.margin * floor;
            if (top === this._challenger) {
                // Same challenger: keep accumulating only while the
                // margin-lead still holds, else restart the window.
                if (!leads) this._challengerSince = tNowMs;
            } else {
                this._challenger = top;
                this._challengerSince = tNowMs;
            }
            if (top === this._challenger && leads
                && this._challengerSince !== null
                && tNowMs - this._challengerSince >= this.takeMs) {
                this._current = top;
                this._challenger = null;
                this._challengerSince = null;
            }
        } else {
            // No qualifying challenger (no current, or the current is the
            // leader): forget any in-flight accumulation.
            this._challenger = null;
            this._challengerSince = null;
        }

        // 4. Initial adoption: no current and someone clearly speaking ->
        //    adopt the leader immediately (a solo speaker is one tick).
        if (this._current === null && top !== null) {
            this._current = top;
        }
    }
}

window.LevelDetector = LevelDetector;

/**
 * SpeakerMirror — the active-speaker video overlay in the dual-screen
 * mirror tab.
 *
 * Shows the CAMERA VIDEO of the participant emitting audio (unmuted) on
 * the second window, as an overlay above the chat/participants columns.
 * The action is a 3-state cycle on the overlay: off -> small (top-right)
 * -> full -> off. Video only — no audio is mirrored. The key bound to
 * the action is deployment config (menus.visio in the config template);
 * this class is key-agnostic.
 *
 * Transport: a tab-to-tab RTCPeerConnection loopback. This class runs in
 * the MAIN tab and reaches into the mirror tab's window directly (the
 * same-origin panelmirror pattern): the mirror RTCPeerConnection is
 * created with the mirror window's own constructor
 * (`new mirrorWin.RTCPeerConnection()`), so the SDP offer/answer is
 * exchanged through direct property access — no server, no channel.
 * Objects the mirror document must treat as its own (the fallback
 * MediaStream, when ontrack delivers no stream) are likewise created
 * with the mirror window's own constructors: a stream built in the main
 * realm is a foreign object there, and `instanceof` on it is unreliable.
 * Speaker switches use replaceTrack(); there is exactly one handshake
 * for the lifetime of the bridge.
 *
 * The active speaker: by default the first camera tile (DOM order) whose
 * mic is not muted and whose video carries a live video track. When the
 * deployment opts in (the options carry `detectorOpts`), the overlay
 * instead follows the LOUDEST sustained unmuted speaker, selected by a
 * LevelDetector (hysteresis + sustained lead, anti-flap) fed from
 * per-participant received-audio levels. Level source, in order of
 * preference: (1) LIVE PATH — the app plays received audio through its
 * own shared AudioContext, not through <audio> elements (the global
 * audios it leaves hold stale tracks); the real levels are on the
 * Room's remote-participant audio publications (native tracks,
 * readyState 'live'), tapped non-invasively (createMediaStreamSource on
 * a one-track wrapper stream — the app's own output graph is untouched,
 * our branch is a silent meter), keyed to the tile by participant
 * identity (identical on both sides); (2) FALLBACK (no Room found — the
 * fixture, or fiber discovery failing) — the streams carried by the
 * <audio> elements (per-tile in the fixture, global outside the tiles),
 * tapped the same non-invasive way, keyed by tile element identity.
 * A speaker without a usable camera shows "no active speaker", not the
 * next-loudest. With no active speaker the overlay shows "no active
 * speaker".
 */
class SpeakerMirror {
    constructor(mirrorWin, options = {}) {
        this._tab = mirrorWin;
        this.tileSel = options.tileSel;
        this.cameraSel = options.cameraSel;
        this.micMutedSel = options.micMutedSel;
        this.tickMs = options.tickMs || 500;
        this.audioSel = options.audioSel || 'audio.mic-audio';
        // The participant name inside a tile (the live app's own markup).
        // The overlay shows the active speaker's name, read from the
        // speaker tile in the MAIN document.
        this.nameSel = options.nameSel
            || '.lk-tile-name, [class*="participant-name"], [data-lk-participant-name]';
        // The optional stream mode (absent in dev: zero behavior change).
        // While the state is 'full', the current speaker's video is
        // captured to a canvas and pushed as JPEG frames over a
        // WebSocket to the local MJPEG bridge (cfg.wsUrl, fps, quality,
        // resMax).
        this.stream = options.stream || null;
        // The level detector is ON only when the deployment opts in
        // (detectorOpts present); otherwise the legacy first-unmuted
        // rule runs unchanged.
        this._detector = (options.detectorOpts !== undefined)
            ? new LevelDetector(options.detectorOpts || {}) : null;
        this._audioCtx = null;
        // The silent meter branches, one per tapped stream. The live
        // path keys by the NATIVE track's .id (a string, stable across
        // rejoins); the <audio> fallback path keys by the MediaStream
        // object. The two prunes discriminate on typeof key, so they
        // never touch the other's entries.
        this._taps = new Map();           // (track id | stream) -> { source, analyser, sink, buf, native? }
        this._room = null;                // the Room, once found (never cache null)
        this._state = 'off';
        this._pc = null;
        this._mirrorPc = null;
        this._sender = null;
        this._remoteStream = null;
        this._timer = null;
        this._current = null;      // { tile, video, track } | null
        this._stream = null;       // { video, ws, timer, canvas, _w, _h } | null
        this._handshakes = 0;
        this._handshaking = false;
        this._forced = new Set();  // main-doc videos carrying data-sm-force
    }

    /** Inject the overlay into the mirror document and start the watcher. */
    start() {
        if (!this._tab || this._tab.closed) return false;
        this._buildOverlay();
        this._timer = setInterval(() => this._tick(), this.tickMs);
        return true;
    }

    state() {
        return this._state;
    }

    /** The action cycle: off -> small -> full -> off. Returns the new state. */
    cycle() {
        this._state = { off: 'small', small: 'full', full: 'off' }[this._state];
        this._applyState();
        return this._state;
    }

    /**
     * Set the overlay state directly: 'off' | 'small' | 'full'. Any
     * other value is a no-op (returns null). Returns the new state.
     */
    setState(state) {
        if (state !== 'off' && state !== 'small' && state !== 'full')
            return null;
        this._state = state;
        this._applyState();
        return this._state;
    }

    /** Idempotent: stop the watcher, close both pcs, remove the overlay. */
    destroy() {
        if (this._timer) { clearInterval(this._timer); this._timer = null; }
        this._stopStream();
        if (this._pc) { try { this._pc.close(); } catch (e) { /* already gone */ } this._pc = null; }
        if (this._mirrorPc) { try { this._mirrorPc.close(); } catch (e) { /* already gone */ } this._mirrorPc = null; }
        this._sender = null;
        this._current = null;
        // Tear down the meter branches (both the per-native-track room
        // taps and the per-stream <audio> fallback taps): the taps are
        // non-invasive (the meeting audio was never routed through our
        // context — it plays its streams directly to the output), so
        // this only removes the silent meter branches; the meeting
        // audio is unaffected.
        for (const [, entry] of this._taps)
            this._disconnectTap(entry);
        this._taps.clear();
        this._room = null;
        if (this._audioCtx) {
            try { this._audioCtx.close(); } catch (e) { /* already closed */ }
            this._audioCtx = null;
        }
        // Clear the fullscreen force markers and the MAIN document's
        // force-style (even mid-'full').
        for (const v of Array.from(this._forced)) this._unforceVideo(v);
        this._forced.clear();
        this._clearForceStyle();
        const o = this._overlay();
        if (o) o.remove();
        const s = this._tab && !this._tab.closed
            ? this._tab.document.getElementById('speaker-overlay-style') : null;
        if (s) s.remove();
    }

    /** The overlay element in the mirror tab, null when the tab is unusable. */
    _overlay() {
        return this._tab && !this._tab.closed
            ? this._tab.document.getElementById('speaker-overlay') : null;
    }

    _buildOverlay() {
        const doc = this._tab.document;
        if (doc.getElementById('speaker-overlay')) return;
        const style = doc.createElement('style');
        style.id = 'speaker-overlay-style';
        style.textContent =
            '#speaker-overlay{position:fixed;z-index:9999;display:none;background:#000;}' +
            '#speaker-overlay.small{display:block;top:8px;right:8px;width:240px;height:135px;}' +
            '#speaker-overlay.full{display:block;inset:0;width:100%;height:100%;}' +
            '#speaker-overlay video{width:100%;height:100%;object-fit:contain;}' +
            '#speaker-nospeaker{display:none;position:absolute;inset:0;align-items:center;' +
            'justify-content:center;color:#ccc;font:14px sans-serif;}' +
            '#speaker-overlay.nospeaker video{visibility:hidden;}' +
            '#speaker-overlay.nospeaker #speaker-nospeaker{display:flex;}' +
            '#speaker-name{position:absolute;left:8px;bottom:8px;padding:2px 8px;' +
            'background:rgba(0,0,0,0.55);color:#fff;font:14px sans-serif;' +
            'border-radius:3px;pointer-events:none;}' +
            '#speaker-name:empty{display:none;}' +
            '#speaker-overlay.full #speaker-name{font-size:22px;padding:4px 12px;}';
        doc.head.appendChild(style);
        const o = doc.createElement('div');
        o.id = 'speaker-overlay';
        o.innerHTML = '<video id="speaker-video" autoplay muted playsinline></video>' +
                      '<div id="speaker-nospeaker">no active speaker</div>' +
                      '<div id="speaker-name"></div>';
        doc.body.appendChild(o);
    }

    /**
     * A video element's live video track, or null. The browser enforces
     * srcObject to be a MediaStream, but a raw MediaStreamTrack is
     * accepted too (defensive).
     */
    _videoTrack(v) {
        const so = v.srcObject;
        if (!so) return null;
        const track = so instanceof MediaStream
            ? (so.getVideoTracks()[0] || null) : so;
        return (track && track.readyState === 'live') ? track : null;
    }

    /**
     * The tile's speaker candidate, or null: an UNMUTED tile whose camera
     * carries a live video track. A muted tile, or a camera tile without
     * a usable stream (dead/recycled), is not a speaker.
     */
    _speakerFrom(tile) {
        // The muted marker is the TILE itself (the live app sets
        // data-lk-audio-muted on the tile) — or a descendant marker.
        if (tile.matches(this.micMutedSel)
            || tile.querySelector(this.micMutedSel)) return null;
        const v = tile.querySelector(this.cameraSel);
        if (!v) return null;
        const track = this._videoTrack(v);
        return track ? { tile: tile, video: v, track: track } : null;
    }

    /**
     * The speaker. Detector OFF (legacy): first camera tile (DOM order)
     * with an unmuted mic and a live video track. Detector ON: the tile
     * matching the active speaker's key — and ONLY that tile: the active
     * speaker without a usable camera shows "no active speaker", not the
     * next-loudest with a camera.
     */
    _resolveSpeaker() {
        const tiles = document.querySelectorAll(this.tileSel);
        if (this._detector) {
            const key = this._detector.current();
            if (!key) return null;
            for (const tile of tiles) {
                if (this._keyOf(tile) === key)
                    return this._speakerFrom(tile);
            }
            return null;
        }
        for (const tile of tiles) {
            const sp = this._speakerFrom(tile);
            if (sp) return sp;
        }
        return null;
    }

    /**
     * The participant key of a tile or an <audio> element: the first
     * string identity found in the element's React fiber chain (walked
     * upward, bounded 25 hops), falling back to el.id, then null. At
     * each hop, in order: `memoizedProps.identity` (a string), a direct
     * object value of the props (`props[name].identity` a string), or
     * the hook chain — the `fiber.memoizedState` links (bounded 40) —
     * `hook.memoizedState.identity` when a string. This build keeps the
     * tile's participant in a fiber HOOK ({name, identity, metadata}),
     * not in the props, so the hook chain matters. The prop names are
     * minified and may change, so match on the value shape, not the
     * names.
     */
    _keyOf(el) {
        try {
            const fiberKey = Object.keys(el)
                .find(k => k.indexOf('__reactFiber$') === 0);
            if (fiberKey) {
                let fiber = el[fiberKey];
                for (let hop = 0; fiber && hop < 25; hop++) {
                    const props = fiber.memoizedProps;
                    if (props && typeof props === 'object') {
                        if (typeof props.identity === 'string')
                            return props.identity;
                        for (const name in props) {
                            const v = props[name];
                            if (v && typeof v === 'object'
                                && typeof v.identity === 'string')
                                return v.identity;
                        }
                    }
                    let hook = fiber.memoizedState;
                    for (let link = 0; hook && link < 40;
                         link++, hook = hook.next) {
                        const st = hook.memoizedState;
                        if (st && typeof st === 'object'
                            && typeof st.identity === 'string')
                            return st.identity;
                    }
                    fiber = fiber.return;
                }
            }
        } catch (e) { /* fiber internals may throw: fall back to el.id */ }
        return el.id || null;
    }

    /**
     * The values of a Map or a plain object (the Room's collections are
     * Maps in the live app; plain-object shaped elsewhere). [] when
     * absent.
     */
    _mapValues(m) {
        if (!m) return [];
        return typeof m.values === 'function'
            ? Array.from(m.values()) : Object.values(m);
    }

    /**
     * The Room's remote participants (a Map or a plain object), via the
     * property or the getter — [] when the Room is not (yet) joined.
     */
    _roomParticipants(room) {
        if (!room) return [];
        const m = room.remoteParticipants
            || (typeof room.getRemoteParticipants === 'function'
                ? room.getRemoteParticipants() : null);
        return this._mapValues(m);
    }

    /**
     * The LiveKit Room object, or null. Discovered from the first
     * tile's React fiber: walk the fiber chain up (bounded 40 hops) for
     * a memoizedProps whose `room` carries remote participants (the
     * property or the getter). The whole walk is try/caught — fiber
     * internals are app-internal and may throw; null just means the
     * <audio> fallback runs. The result is cached on this._room;
     * re-resolved on a tick only while the cached room has no remote
     * participants yet (they appear after join) — a null is never
     * cached permanently.
     */
    _findRoom() {
        if (this._room) {
            if (this._roomParticipants(this._room).length > 0)
                return this._room;
            this._room = null;           // still empty: re-resolve
        }
        try {
            const tile = document.querySelector(this.tileSel);
            if (!tile) return null;
            const fiberKey = Object.keys(tile)
                .find(k => k.indexOf('__reactFiber$') === 0);
            if (!fiberKey) return null;
            let fiber = tile[fiberKey];
            for (let hop = 0; fiber && hop < 40;
                 hop++, fiber = fiber.return) {
                const props = fiber.memoizedProps;
                const room = props && props.room;
                if (room && (room.remoteParticipants
                             || typeof room.getRemoteParticipants === 'function')) {
                    this._room = room;
                    return room;
                }
            }
        } catch (e) { /* fiber internals may throw: no Room this tick */ }
        return null;
    }

    /**
     * The shared AudioContext, created lazily on first use. A suspended
     * context is resumed (non-blocking) — headless has no user gesture.
     */
    _ensureAudioCtx() {
        if (!this._audioCtx) {
            this._audioCtx = new AudioContext();
            if (this._audioCtx.state === 'suspended')
                this._audioCtx.resume();
        }
        return this._audioCtx;
    }

    /**
     * The non-invasive tap graph for one MediaStream:
     * source -> analyser(fftSize 1024) -> gain(0) -> destination. The
     * analyser must sit in the destination pull graph or WebAudio never
     * processes it (it would read zeros), and the zero-gain sink keeps
     * the branch silent — connecting the analyser straight to
     * destination would play the stream a second time (audible
     * duplication of the meeting audio). The audio's own output path
     * (the element, or the app's shared context) is untouched by our
     * graph: this branch is a silent meter.
     */
    _buildTap(ctx, stream) {
        const src = ctx.createMediaStreamSource(stream);
        const an = ctx.createAnalyser();
        an.fftSize = 1024;
        const sink = ctx.createGain();
        sink.gain.value = 0;
        src.connect(an);
        an.connect(sink);
        sink.connect(ctx.destination);
        return { source: src, analyser: an, sink: sink, buf: new Float32Array(1024) };
    }

    /**
     * The stream's tap entry, created once per stream (a second
     * createMediaStreamSource on the same stream throws).
     */
    _tapFor(stream) {
        let entry = this._taps.get(stream);
        if (entry) return entry;
        entry = this._buildTap(this._ensureAudioCtx(), stream);
        this._taps.set(stream, entry);
        return entry;
    }

    /**
     * The tap entry for a NATIVE track (the live path): wrap it in a
     * one-track MediaStream and cache by the native track's .id — the
     * wrapper stream object is rebuilt on rejoin, but the native sid
     * (TR_…) is stable, so a rejoin reuses the entry instead of
     * stacking a second tap on a track the context already owns.
     */
    _roomTapFor(native) {
        let entry = this._taps.get(native.id);
        if (entry) return entry;
        entry = this._buildTap(this._ensureAudioCtx(), new MediaStream([native]));
        entry.native = native;
        this._taps.set(native.id, entry);
        return entry;
    }

    /**
     * Disconnect a tap's silent branch (source + analyser + sink). The
     * branch never carried the meeting audio, so nothing else is
     * affected.
     */
    _disconnectTap(entry) {
        try { entry.source.disconnect(); } catch (e) { /* gone */ }
        try { entry.analyser.disconnect(); } catch (e) { /* gone */ }
        try { entry.sink.disconnect(); } catch (e) { /* gone */ }
    }

    /** The entry's current RMS (a fresh analyser read into its buf). */
    _rmsOfEntry(entry) {
        entry.analyser.getFloatTimeDomainData(entry.buf);
        let sum = 0;
        for (let i = 0; i < entry.buf.length; i++)
            sum += entry.buf[i] * entry.buf[i];
        return Math.sqrt(sum / entry.buf.length);
    }

    /**
     * The element's current RMS level (its srcObject stream, tapped), or
     * null when it carries no live audio track.
     */
    _rmsOf(el) {
        const so = el.srcObject;
        if (!so || !(so instanceof MediaStream)) return null;
        const track = so.getAudioTracks()[0];
        if (!track || track.readyState !== 'live') return null;
        return this._rmsOfEntry(this._tapFor(so));
    }

    /**
     * The per-participant level map ({ key: rms }) for one tick.
     *
     * Live path (a Room is found): the app plays received audio
     * through its own shared AudioContext, not through <audio>
     * elements (the global audios it leaves hold STALE tracks from a
     * previous join) — so the levels are read from the Room's remote
     * participants' live audio publications, keyed by participant
     * identity (the same string the tile's fiber carries, so
     * _resolveSpeaker matches).
     *
     * Fallback path (no Room — the fixture, or fiber discovery
     * failing): the fix-round-1 <audio> passes, unchanged.
     */
    _sampleLevels() {
        const room = this._findRoom();
        if (room) return this._levelsRoom(room);
        return this._levelsAudio();
    }

    /**
     * The live-path level map: per remote participant, the level of
     * its (single) live audio publication —
     * pub.track.mediaStreamTrack (or the private alias), readyState
     * 'live' — tapped non-invasively, keyed p.identity. Taps are
     * cached per NATIVE track (.id, stable across rejoins). A
     * participant with no live audio pub (muted/unpublished)
     * contributes no key. Prunes room taps whose native track is not
     * live any more.
     */
    _levelsRoom(room) {
        const levels = {};
        for (const p of this._roomParticipants(room)) {
            if (!p) continue;
            const key = p.identity;
            if (typeof key !== 'string' || key === '') continue;
            for (const pub of this._mapValues(p.audioTrackPublications)) {
                const tr = pub && pub.track;
                if (!tr || tr.kind !== 'audio') continue;
                const native = tr.mediaStreamTrack || tr._mediaStreamTrack;
                if (!native || native.readyState !== 'live') continue;
                levels[key] = this._rmsOfEntry(this._roomTapFor(native));
                break;               // the participant's level: its live pub
            }
        }
        // Prune room taps whose native track ended/stopped. String keys
        // are the room path's (the fallback path keys by stream
        // object), so this never touches the other's entries.
        for (const [key, entry] of this._taps) {
            if (typeof key !== 'string') continue;
            if (entry.native && entry.native.readyState !== 'live') {
                this._disconnectTap(entry);
                this._taps.delete(key);
            }
        }
        return levels;
    }

    /**
     * The fallback level map (no Room): the fix-round-1 <audio>
     * passes, unchanged. No camera filter here: a loud speaker without
     * a camera must still become the active speaker (the camera
     * requirement is enforced in _resolveSpeaker). Muted tiles
     * contribute no level (the app does not send their audio); the
     * global pass does not check mute (muted audio is naturally
     * silent).
     */
    _levelsAudio() {
        const levels = {};
        const tiles = document.querySelectorAll(this.tileSel);
        for (const tile of tiles) {
            if (tile.matches(this.micMutedSel)
                || tile.querySelector(this.micMutedSel)) continue;
            const el = tile.querySelector(this.audioSel);
            if (el && el.srcObject) {
                const rms = this._rmsOf(el);
                if (rms !== null) levels[this._keyOf(tile)] = rms;
            }
        }
        const audios = document.querySelectorAll('audio');
        for (const el of audios) {
            if (el.closest(this.tileSel)) continue;
            const so = el.srcObject;
            if (!so || !(so instanceof MediaStream)) continue;
            const track = so.getAudioTracks()[0];
            if (!track || track.readyState !== 'live') continue;
            const key = this._keyOf(el);
            if (key) {
                const rms = this._rmsOf(el);
                if (rms !== null) levels[key] = rms;
            }
        }
        // Prune taps whose stream is gone: no <audio> in the document
        // carries it as srcObject any more, and/or all its audio tracks
        // are ended. Stream-object keys only — string keys belong to
        // the live path.
        const used = new Set();
        for (const el of document.querySelectorAll('audio'))
            if (el.srcObject instanceof MediaStream) used.add(el.srcObject);
        for (const [key, entry] of this._taps) {
            if (typeof key === 'string') continue;
            const stream = key;
            const allEnded = stream.getAudioTracks().length > 0
                && stream.getAudioTracks().every(t => t.readyState !== 'live');
            if (!used.has(stream) || allEnded) {
                this._disconnectTap(entry);
                this._taps.delete(stream);
            }
        }
        return levels;
    }

    _applyState() {
        const o = this._overlay();
        if (!o) return;
        o.classList.remove('small', 'full');
        if (this._state === 'off') {
            this._detach();
            this._syncForce();     // leaving 'full' clears immediately
            this._syncStream();
            return;
        }
        o.classList.add(this._state);
        this._tick();              // do not wait for the next watcher tick
        this._syncForce();         // entering 'full' forces immediately
        this._syncStream();
    }

    /** Re-resolve the speaker and attach/detach as needed. */
    _tick() {
        if (this._state === 'off' || !this._tab || this._tab.closed) return;
        if (this._detector) {
            this._detector.update(performance.now(), this._sampleLevels());
        }
        const sp = this._resolveSpeaker();
        if (sp && (!this._current || this._current.track !== sp.track
                   || this._current.video !== sp.video)) {
            // A switch cannot be delivered while the first handshake is
            // in flight (_attach would drop it and nothing would retry —
            // _current would already match). Keep it pending: the next
            // tick re-adopts once the handshake has settled.
            if (this._handshaking) return;
            this._current = sp;
            this._attach(sp.track);
        } else if (!sp) {
            // No speaker (or never was one): the visible overlay must show
            // "no active speaker" — _detach is idempotent.
            this._current = null;
            this._detach();
        }
        // Keep the name label in step with the speaker: read the tile
        // name in the MAIN document, write it into the mirror document
        // (only when changed — the tick runs every tickMs).
        const nm = this._tab && !this._tab.closed
            ? this._tab.document.getElementById('speaker-name') : null;
        if (nm) {
            const n = sp ? sp.tile.querySelector(this.nameSel) : null;
            const name = n ? n.textContent.trim() : '';
            if (nm.textContent !== name) nm.textContent = name;
        }
        this._syncForce();
        this._syncStream();
    }

    _attach(track) {
        const o = this._overlay();
        if (!o || this._handshaking) return;
        this._handshaking = true;
        (async () => {
            try {
                if (!this._pc) await this._handshake();
                await this._sender.replaceTrack(track);
                // A detach or a speaker switch may have landed while the
                // replaceTrack was in flight: only restore the video if
                // this track is still the current one. Re-attach after a
                // detach also needs the srcObject put back — replaceTrack
                // reuses the existing remote stream without re-firing
                // ontrack.
                if (this._current && this._current.track === track) {
                    const v = this._tab.document.getElementById('speaker-video');
                    if (v && this._remoteStream) v.srcObject = this._remoteStream;
                    o.classList.remove('nospeaker');
                }
            } catch (e) {
                console.error('[SpeakerMirror] attach failed:', e);
                // A failed handshake leaves _pc/_sender half-built: the
                // next attach would skip the handshake (the pc exists) and
                // replaceTrack on a never-negotiated connection. Reset the
                // bridge so the next attach re-handshakes; _current is
                // cleared so the next tick re-adopts the speaker.
                if (!this._remoteStream) {
                    if (this._pc) { try { this._pc.close(); } catch (e2) { /* closed */ } this._pc = null; }
                    if (this._mirrorPc) { try { this._mirrorPc.close(); } catch (e2) { /* closed */ } this._mirrorPc = null; }
                    this._sender = null;
                    this._current = null;
                }
            } finally {
                this._handshaking = false;
            }
        })();
    }

    _detach() {
        const o = this._overlay();
        if (!o) return;
        o.classList.add('nospeaker');
        // Forget the attachment: the next _tick must re-attach (the off
        // path detaches without going through _tick's speaker branch).
        this._current = null;
        // replaceTrack(null) stops the remote track but the receiver keeps
        // its stream object — clear it so the video shows nothing.
        const v = this._tab.document.getElementById('speaker-video');
        if (v) v.srcObject = null;
        // Clear the name so a stale label never lingers (the off path
        // detaches without going through _tick's name sync).
        const nm = this._tab.document.getElementById('speaker-name');
        if (nm) nm.textContent = '';
        if (this._sender) {
            this._sender.replaceTrack(null).catch(() => { /* closed */ });
        }
    }

    /**
     * The force-style in the MAIN document, created once. A video that
     * carries data-sm-force="1" is pinned to a full 1920x1080 canvas at
     * a fixed position, invisible, behind everything — while the mirror
     * shows it fullscreen, the main view keeps running a crisp feed at
     * the resolution the stream actually encodes. The values mirror the
     * slide-streamer's force-style exactly.
     */
    _ensureForceStyle() {
        if (document.getElementById('speaker-force-style')) return;
        const style = document.createElement('style');
        style.id = 'speaker-force-style';
        style.textContent = 'video[data-sm-force="1"]{width:1920px !important;height:1080px !important;max-width:none !important;max-height:none !important;min-width:0 !important;min-height:0 !important;position:fixed !important;top:0 !important;left:0 !important;opacity:0 !important;z-index:-1 !important;}';
        document.head.appendChild(style);
    }

    /** Remove the force-style from the MAIN document, if present. */
    _clearForceStyle() {
        const style = document.getElementById('speaker-force-style');
        if (style) style.remove();
    }

    /** Mark a video as forced and ensure the force-style exists. */
    _forceVideo(v) {
        if (v && !v.hasAttribute('data-sm-force')) {
            v.setAttribute('data-sm-force', '1');
            this._forced.add(v);
            this._ensureForceStyle();
        }
    }

    /** Unmark a video that is forced. */
    _unforceVideo(v) {
        if (v && v.hasAttribute('data-sm-force')) {
            v.removeAttribute('data-sm-force');
            this._forced.delete(v);
        }
    }

    /**
     * The single decision point for the force-style: while the state is
     * 'full' and a speaker with a video exists, exactly that speaker's
     * video is forced; otherwise every marker and the style are
     * removed. Re-run every tick so the marker moves with a speaker
     * switch and survives the app recreating the video element or
     * stripping the attribute.
     */
    _syncForce() {
        const want = (this._state === 'full' && this._current
            && this._current.video) ? this._current.video : null;
        for (const v of Array.from(this._forced))
            if (v !== want) this._unforceVideo(v);
        if (want) this._forceVideo(want);
        else this._clearForceStyle();
    }

    /**
     * The single decision point for the stream mode (the stream option
     * absent: a no-op). While the state is 'full' and a speaker with a
     * video exists, exactly that speaker's video is streamed; otherwise
     * nothing is. Re-run on every state change and tick, so the stream
     * follows the speaker and starts/stops with the state.
     */
    _syncStream() {
        if (!this.stream) return;
        const want = (this._state === 'full' && this._current
            && this._current.video) ? this._current.video : null;
        if (want === null) { this._stopStream(); return; }
        if (this._stream && this._stream.video === want) return;
        this._stopStream();
        this._startStream(want);
    }

    /**
     * Start capturing `video` to a canvas and pushing JPEG frames over
     * a WebSocket (cfg.wsUrl). The canvas is resized to the source's
     * intrinsic size scaled down to resMax (even dimensions, min 2). A
     * frame that races a stop is dropped (this._stream may point at a
     * different capture by the time the async blob resolves).
     */
    _startStream(video) {
        const cfg = this.stream;
        const ws = new WebSocket(cfg.wsUrl);
        ws.binaryType = 'arraybuffer';
        const stream = { video: video, ws: ws, timer: null,
                         canvas: null, _w: 0, _h: 0 };
        this._stream = stream;
        const capture = () => {
            if (ws.readyState !== WebSocket.OPEN) return;
            const srcW = video.videoWidth;
            const srcH = video.videoHeight;
            if (!srcW || !srcH) return;        // no data yet
            // (Re)create the canvas when the target size changed: the
            // source's intrinsic size scaled down to resMax, even
            // dimensions (min 2).
            const k = Math.min(1, (cfg.resMax || 1280) / Math.max(srcW, srcH));
            const w = Math.max(2, Math.floor(srcW * k / 2) * 2);
            const h = Math.max(2, Math.floor(srcH * k / 2) * 2);
            if (stream._w !== w || stream._h !== h) {
                stream._w = w;
                stream._h = h;
                const c = document.createElement('canvas');
                c.width = w;
                c.height = h;
                stream.canvas = c;
            }
            try {
                stream.canvas.getContext('2d').drawImage(video, 0, 0, w, h);
            } catch (e) { /* not ready yet */ }
            stream.canvas.toBlob(blob => {
                if (!blob) return;
                blob.arrayBuffer().then(buf => {
                    if (this._stream === stream
                        && ws.readyState === WebSocket.OPEN)
                        ws.send(buf);
                }, () => { /* the blob is gone: skip the frame */ });
            }, 'image/jpeg', cfg.quality !== undefined ? cfg.quality : 0.85);
        };
        ws.onopen = () => {
            stream.timer = setInterval(capture,
                Math.max(20, Math.floor(1000 / (cfg.fps || 25))));
        };
        ws.onclose = () => {
            // A dead socket (or a dropped connection) ends this capture;
            // the next _syncStream tick restarts it (a reconnect).
            if (this._stream === stream) this._stopStream();
        };
    }

    /** Stop the stream capture (idempotent; a no-op without one). */
    _stopStream() {
        if (!this._stream) return;
        const s = this._stream;
        this._stream = null;
        if (s.timer) { clearInterval(s.timer); s.timer = null; }
        try { s.ws.close(); } catch (e) { /* already closed */ }
    }

    /**
     * Wait for ICE gathering to finish. The loopback has no trickle
     * channel: the other peer only ever sees the localDescription read at
     * exchange time. Gathering completes asynchronously after
     * setLocalDescription, so reading the SDP early hands over zero
     * candidates — neither side ever learns the other's, and the
     * connection stalls at 'new' forever (no media, video black).
     */
    _waitGathered(pc, timeoutMs = 3000) {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                pc.removeEventListener('icegatheringstatechange', check);
                reject(new Error('ICE gathering did not complete in ' + timeoutMs + 'ms'));
            }, timeoutMs);
            const check = () => {
                if (pc.iceGatheringState === 'complete') {
                    clearTimeout(timer);
                    pc.removeEventListener('icegatheringstatechange', check);
                    resolve();
                }
            };
            pc.addEventListener('icegatheringstatechange', check);
            check();
        });
    }

    /** The one handshake for the lifetime of the bridge. */
    async _handshake() {
        this._pc = new RTCPeerConnection();
        this._mirrorPc = new this._tab.RTCPeerConnection();
        this._sender = this._pc.addTransceiver('video').sender;
        this._mirrorPc.ontrack = (e) => {
            const v = this._tab.document.getElementById('speaker-video');
            // ontrack often delivers no stream: build the fallback with
            // the MIRROR window's MediaStream, so the mirror document
            // sees a same-realm object (a main-realm stream is foreign
            // there and its instanceof is unreliable).
            this._remoteStream = e.streams[0] || new this._tab.MediaStream([e.track]);
            if (v) v.srcObject = this._remoteStream;
        };
        const offer = await this._pc.createOffer();
        await this._pc.setLocalDescription(offer);
        await this._waitGathered(this._pc);
        await this._mirrorPc.setRemoteDescription(this._pc.localDescription);
        const answer = await this._mirrorPc.createAnswer();
        await this._mirrorPc.setLocalDescription(answer);
        await this._waitGathered(this._mirrorPc);
        await this._pc.setRemoteDescription(this._mirrorPc.localDescription);
        this._handshakes++;
    }
}

window.SpeakerMirror = SpeakerMirror;
