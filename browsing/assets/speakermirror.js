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
 * the second window. Without a share the render target is the mirror
 * document's PERMANENT speaker slot (the PanelMirror rail card
 * `#rail-speaker`, selected by options.slotSel) and the action toggles
 * slot <-> full — the card is always on (its placeholder shows when
 * nobody is speaking), so there is no 'off' non-share. While a share is
 * active the render target is the floating overlay (top-right
 * thumbnail) and the action toggles off <-> small — 'full' is skipped
 * (it would cover the shared content). Video only — no audio is
 * mirrored. The key bound to the action is deployment config
 * (menus.visio in the config template); this class is key-agnostic.
 *
 * Transport: a plain cross-realm `srcObject` assignment. This class runs
 * in the MAIN tab and reaches into the mirror tab's window directly (the
 * same-origin panelmirror pattern): the active speaker's tile camera
 * video (`video.cam` in the MAIN document) carries the participant's
 * live MediaStream (or a raw MediaStreamTrack) as its srcObject — that
 * object is read in the main realm and assigned straight onto the
 * mirror overlay `<video id="speaker-video">`, which lives in the MIRROR
 * document. Spike ruling (cross-realm srcObject probe): the
 * main-realm stream assigned cross-realm renders at full frame rate;
 * playback is unaffected by the mirror realm's false `instanceof
 * MediaStream` brand check on the foreign object — so there is no RTCP
 * loopback, no handshake, and no cross-realm instanceof guards to add.
 * A speaker switch is a plain srcObject swap to the new tile's stream;
 * no speaker → srcObject null (the overlay keeps its `nospeaker` UI).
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
        // A share tile ("<name>'s screen"): during a screen share the live
        // app keeps the sharer's camera tile AND adds a separate share
        // tile that carries the SAME participant identity in its React
        // fiber. The speaker lookup must never resolve to a share tile
        // (it has no camera video and a "…'s screen" name) — see
        // _tileByKey/_shareTileByKey. The tile itself carries the
        // data-lk-source attribute in the live app.
        this.shareTileSel = options.shareTileSel
            || '[data-lk-source="screen_share"]';
        this.micMutedSel = options.micMutedSel;
        this.tickMs = options.tickMs || 500;
        this.audioSel = options.audioSel || 'audio.mic-audio';
        // The participant name inside a tile (the live app's own markup).
        // The overlay shows the active speaker's name, read from the
        // speaker tile in the MAIN document.
        this.nameSel = options.nameSel
            || '.lk-tile-name, [class*="participant-name"], [data-lk-participant-name]';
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
        // The render-target state. Non-share: 'slot' (the default — the
        // permanent slot card is always on) | 'full'. Share: 'off' |
        // 'small' (the floating thumbnail; 'full' is unavailable — it
        // would cover the shared content). See cycle/setState/
        // setShareActive for the mode sets and the edge coercions.
        this._state = 'slot';
        // The slot card selector in the mirror document (PanelMirror's
        // #rail-speaker rail card). A selector, so a deployment (or a
        // test) can point it elsewhere.
        this._slotSel = options.slotSel || '#rail-speaker';
        // True while a screen share is active (set by the visio.js pump).
        // While sharing the 2nd screen shows the shared content, so the
        // overlay is always the thumbnail: 'full' is unavailable (it would
        // cover the slides) and the key-7 cycle skips it (off <-> small).
        // See setShareActive/cycle/setState.
        this._shareActive = false;
        this._timer = null;
        this._current = null;      // { tile, video, track } | null
        // Rule 2 (stickiness): the key of the last speaker we actually
        // showed. While the detector is quiet (nobody talking) we keep
        // this speaker's video alive if it still exists. Set in _tick on
        // attach, read in _resolveSpeaker; validated on use (a stale key
        // whose video is gone simply falls through to rule 1).
        this._lastActiveKey = null;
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

    /**
     * The action cycle. Without a share: slot -> full -> slot (the
     * permanent slot card is the default render target). While a share
     * is active: off -> small -> off — 'full' is SKIPPED (it would cover
     * the shared content). Skipping rather than relying on a per-tick
     * full->small downgrade keeps the user able to UNPIN (reach 'off')
     * during a share: a per-tick revert would push 'full' back to
     * 'small' before the next key press, trapping the cycle on 'small'.
     * A state not in the mode's table (a stale cross-mode state) falls
     * back to the mode's starting state: 'off' sharing, 'slot' not.
     * Returns the new state.
     */
    cycle() {
        const table = this._shareActive
            ? { off: 'small', small: 'off' }          // full skipped
            : { slot: 'full', full: 'slot' };
        this._state = table[this._state]
            || (this._shareActive ? 'off' : 'slot');
        this._applyState();
        return this._state;
    }

    /**
     * Set the state directly, validating against the MODE's set with
     * coercion. Non-share: 'slot' | 'full' — 'small' and 'off' are
     * share-only and coerce to 'slot' (the permanent default). Share:
     * 'off' | 'small' — 'slot' coerces to 'off' and 'full' to 'small'
     * (full is unavailable — it would cover the shared content). Any
     * other value is a no-op (returns null). Returns the new state.
     */
    setState(state) {
        if (this._shareActive) {
            if (state === 'slot') state = 'off';
            else if (state === 'full') state = 'small';
            if (state !== 'off' && state !== 'small') return null;
        } else {
            if (state === 'small' || state === 'off') state = 'slot';
            if (state !== 'slot' && state !== 'full') return null;
        }
        this._state = state;
        this._applyState();
        return this._state;
    }

    /**
     * Flag whether a screen share is active (called by the visio.js pump
     * each tick). Idempotent: only the transitions act, and each edge
     * coerces the state into the new mode's set:
     *   false->true: any state -> 'small' (the thumbnail is the share
     *                default — 'full' would cover the shared content,
     *                'slot' is the permanent non-share default with no
     *                share counterpart).
     *   true->false: any share state ('off', 'small') -> 'slot' — a share
     *                end always returns to the slot (the non-share default),
     *                including 'off' (reached by unpinning during the share —
     *                the share cycle is off <-> small).
     */
    setShareActive(on) {
        on = !!on;
        if (on === this._shareActive) return;   // idempotent: no re-apply
        this._shareActive = on;
        let changed = false;
        if (on) {
            // Any state -> 'small': the thumbnail is the share default
            // (whatever the detection state — a live speaker renders in
            // the thumbnail, no speaker shows its placeholder).
            if (this._state !== 'small') {
                this._state = 'small';
                changed = true;
            }
        } else {
            // Any share-mode state ('off' or 'small' — 'full' is not
            // reachable while sharing) returns to the slot: a share may
            // have been unpinned to 'off' during the run, and 'off' must
            // not survive into non-share mode (it is not a valid
            // non-share state, and _tick would freeze the slot card).
            this._state = 'slot';
            changed = true;
        }
        if (changed) this._applyState();
    }

    /** Idempotent: stop the watcher, detach the overlay video, remove the overlay. */
    destroy() {
        if (this._timer) { clearInterval(this._timer); this._timer = null; }
        this._current = null;
        // Detach the overlay video (idempotent; the element is removed
        // below — a held reference must see srcObject null).
        const v = this._tab && !this._tab.closed
            ? this._tab.document.getElementById('speaker-video') : null;
        if (v) v.srcObject = null;
        // Reset the slot card, if any (idempotent — a held reference to
        // its video must see srcObject null and the card classless).
        this._clearSlot();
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
            '#speaker-overlay.full #speaker-name{font-size:22px;padding:4px 12px;}' +
            // name-only: the detected speaker has no camera — hide the
            // video, suppress the no-speaker text, center the name.
            '#speaker-overlay.nameonly video{visibility:hidden;}' +
            '#speaker-overlay.nameonly #speaker-nospeaker{display:none;}' +
            '#speaker-overlay.nameonly #speaker-name{left:50%;top:50%;' +
            'bottom:auto;transform:translate(-50%,-50%);font-size:18px;' +
            'padding:6px 16px;text-align:center;white-space:nowrap;}' +
            // During a share (body.sharing — toggled by PanelMirror's
            // showShareVideo/hideShareVideo) the name-only chip sits
            // top-right (a corner) instead of covering the middle of the
            // slides.
            'body.sharing #speaker-overlay.nameonly #speaker-name{' +
            'right:8px;left:auto;top:8px;bottom:auto;transform:none;' +
            'font-size:14px;padding:2px 8px;text-align:left;' +
            'white-space:normal;}';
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
     * with an unmuted mic and a live video track. Detector ON, in
     * priority order — the LEVEL DETECTOR is the reliable "who is talking"
     * signal (loudest above threshold, hysteresis + sustained lead); a
     * "video + open mic" tile is NOT reliable (an unmuted-but-silent person
     * is not the speaker), so we never fall back to one on a guess:
     *   1. The detected speaker, with a usable camera -> its video + name.
     *   2. The detected speaker, WITHOUT a usable camera -> its NAME only
     *      (no video, not "no active speaker", not the next-loudest video).
     *   3. Nobody detected + the last shown speaker's video still exists
     *      -> keep it (rule 2, stickiness: they stopped talking).
     *   4. Nobody detected (and no sticky video) -> "no active speaker".
     */
    _resolveSpeaker() {
        const tiles = document.querySelectorAll(this.tileSel);
        if (this._detector) {
            const key = this._detector.current();
            if (key) {
                const sp = this._speakerByKey(key, tiles);
                if (sp) return sp;   // 1. detected, has a camera
                const tile = this._tileByKey(key, tiles);
                if (tile)
                    return { tile: tile, video: null, track: null,
                             nameOnly: true };   // 2. detected, no camera
                // 2b. detected, no camera tile, but a share tile exists for
                //     the same participant (sharer, camera off): name-only,
                //     with _tick's name sync cleaning the "…'s screen" name.
                const shareTile = this._shareTileByKey(key, tiles);
                if (shareTile)
                    return { tile: shareTile, video: null, track: null,
                             nameOnly: true, fromShareTile: true };
                return null;                 // stale key -> no active speaker
            }
            // Nobody is detected as speaking (silent gap):
            if (this._lastActiveKey) {
                const sp = this._speakerByKey(this._lastActiveKey, tiles);
                if (sp) return sp;   // 3. rule 2: the last speaker's video is alive
            }
            return null;              // 4. no active speaker (no video+mic guess)
        }
        return this._firstVideoMicSpeaker(tiles);       // legacy
    }

    /** The tile matching `key` (whatever its camera state), else null.
     *  Share tiles are NEVER returned: during a share the sharer's share
     *  tile carries the same identity as their camera tile and can come
     *  first in DOM order — resolving to it would show a "…'s screen"
     *  name and no camera video. */
    _tileByKey(key, tiles) {
        for (const tile of tiles) {
            if (tile.matches(this.shareTileSel)) continue;
            if (this._keyOf(tile) === key) return tile;
        }
        return null;
    }

    /** The sharer's SHARE tile matching `key`, else null. Used only as a
     *  last resort when the sharer has no camera tile (camera off) but is
     *  sharing: it yields a name-only overlay, and _tick's name sync
     *  strips the "…'s screen" suffix the share tile carries. */
    _shareTileByKey(key, tiles) {
        for (const tile of tiles) {
            if (!tile.matches(this.shareTileSel)) continue;
            if (this._keyOf(tile) === key) return tile;
        }
        return null;
    }

    /** The tile matching `key`, if it is a usable video+mic speaker, else null. */
    _speakerByKey(key, tiles) {
        const tile = this._tileByKey(key, tiles);
        return tile ? this._speakerFrom(tile) : null;
    }

    /** The first tile in DOM order that is a usable video+mic speaker, else null. */
    _firstVideoMicSpeaker(tiles) {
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
        if (this._state === 'slot') {
            // The slot card is the render target: the overlay is
            // detached (its video and name cleared) and the card is
            // rendered — placeholder until a speaker resolves.
            this._detach();
            this._clearSlot();
            this._tick();          // do not wait for the next watcher tick
            return;
        }
        if (this._state === 'off') {
            this._detach();
            this._clearSlot();    // 'off' renders nothing anywhere — the
            this._syncForce();    // slot card too (leaving 'full' clears
            return;               // immediately)
        }
        // 'small'/'full': the floating overlay is the render target.
        // Forget the attachment so the tick re-attaches — the slot and
        // the overlay are different <video> elements, so a speaker shown
        // in the slot is not yet attached to the overlay video. The slot
        // card goes back to its clean state (leaving it clears the slot
        // video and its classes).
        this._current = null;
        this._clearSlot();
        o.classList.add(this._state);
        this._tick();              // do not wait for the next watcher tick
        this._syncForce();         // entering 'full' forces immediately
    }

    /** Re-resolve the speaker and render into the active target. */
    _tick() {
        if (this._state === 'off' || !this._tab || this._tab.closed) return;
        if (this._detector) {
            this._detector.update(performance.now(), this._sampleLevels());
        }
        const sp = this._resolveSpeaker();
        const switched = sp && !this._sameSpeaker(this._current, sp);
        if (sp && switched) {
            // A switch is a plain srcObject swap (or a name-only swap):
            // the assignment is synchronous, so no deferral is possible.
            this._current = sp;
            // Rule 2: remember who we are now showing, so a later silent
            // gap sticks to this speaker's video while it still exists.
            this._lastActiveKey = this._keyOf(sp.tile);
        } else if (!sp) {
            // No speaker (or never was one): the render target must show
            // "no active speaker" — the render below is idempotent.
            this._current = null;
        }
        if (this._state === 'slot') {
            // The slot card (the non-share default) is the render target.
            this._renderSlot(sp);
        } else {
            // The floating overlay (small/full) is the render target.
            if (sp && switched) {
                if (sp.nameOnly) this._attachNameOnly(sp.tile);
                else this._attach(sp.video);
            } else if (!sp) {
                this._detach();
            }
            // Keep the name label in step with the speaker: read the tile
            // name in the MAIN document, write it into the mirror document
            // (only when changed — the tick runs every tickMs).
            const nm = this._tab && !this._tab.closed
                ? this._tab.document.getElementById('speaker-name') : null;
            if (nm) {
                const name = this._speakerName(sp);
                if (nm.textContent !== name) nm.textContent = name;
            }
        }
        this._syncForce();
    }

    /** The slot card (this._slotSel) in the mirror document, null when
     *  the tab is unusable or the card is absent (no rail). */
    _slotCard() {
        return this._tab && !this._tab.closed
            ? this._tab.document.querySelector(this._slotSel) : null;
    }

    /**
     * The slot render (the non-share default): write the resolution into
     * the slot card — a speaker with a usable camera -> the slot video's
     * srcObject + 'speaking' + name; a name-only speaker -> 'nameonly' +
     * name, detached video; no speaker -> 'nospeaker', detached video
     * (the card's static placeholder text shows). When the slot card is
     * ABSENT from the document (no rail), nothing is rendered and nothing
     * throws.
     */
    _renderSlot(sp) {
        const card = this._slotCard();
        if (!card) return;
        card.classList.remove('speaking', 'nameonly', 'nospeaker');
        const v = this._tab.document.getElementById('slot-video');
        const nm = this._tab.document.getElementById('slot-name');
        if (sp) {
            if (sp.nameOnly) {
                // The detected speaker has NO usable camera: name only —
                // not "no active speaker" (they ARE the speaker) and not
                // the next-loudest person's video.
                card.classList.add('nameonly');
                if (v) v.srcObject = null;
            } else {
                // Speaker with a usable camera: the slot video carries
                // their live source (cross-realm, like the overlay).
                card.classList.add('speaking');
                const src = sp.video && sp.video.srcObject;
                if (v && src && v.srcObject !== src) v.srcObject = src;
            }
        } else {
            card.classList.add('nospeaker');
            if (v) v.srcObject = null;
        }
        if (nm) {
            const name = this._speakerName(sp);
            if (nm.textContent !== name) nm.textContent = name;
        }
    }

    /**
     * Reset the slot card to its clean state: no mode class and a
     * detached video. A no-op when the slot card is absent.
     */
    _clearSlot() {
        const card = this._slotCard();
        if (!card) return;
        card.classList.remove('speaking', 'nameonly', 'nospeaker');
        const v = this._tab.document.getElementById('slot-video');
        if (v) v.srcObject = null;
    }

    /**
     * The display name of a resolved speaker ('' for none): the tile
     * name in the MAIN document, with the "<name>'s screen" suffix
     * stripped when the name came from a share tile (the apostrophe may
     * be straight (U+0027) or typographic (U+2019), so match both).
     */
    _speakerName(sp) {
        if (!sp) return '';
        const n = sp.tile.querySelector(this.nameSel);
        let name = n ? n.textContent.trim() : '';
        if (sp.fromShareTile)
            name = name.replace(/['\u2019]s screen$/i, '');
        return name;
    }

    /**
     * The srcObject transport: assign the speaker tile's LIVE source
     * (read in the MAIN realm) onto the mirror overlay video (MIRROR
     * realm). A plain cross-realm assignment — spike-verified to render
     * at full frame rate with no RTCP loopback and no cross-realm
     * instanceof guards. `video.srcObject` is the tile camera's
     * MediaStream (or a raw MediaStreamTrack, the _videoTrack defensive
     * branch — <video>.srcObject accepts both).
     */
    _attach(video) {
        const o = this._overlay();
        if (!o) return;
        const v = this._tab.document.getElementById('speaker-video');
        const src = video && video.srcObject;
        if (v && src && v.srcObject !== src) v.srcObject = src;
        o.classList.remove('nospeaker', 'nameonly');
    }

    /**
     * The "name only" attach: the detected active speaker has NO usable
     * camera, so we show their NAME (no video) — not "no active speaker"
     * (they ARE the speaker) and not the next-loudest person's video.
     * The name itself is written by _tick's name sync; here we only flip
     * the overlay's mode (hide the video, suppress the no-speaker text).
     */
    _attachNameOnly(tile) {
        const o = this._overlay();
        if (!o) return;
        o.classList.remove('nospeaker');
        o.classList.add('nameonly');
        // No video for a camera-less speaker.
        const v = this._tab.document.getElementById('speaker-video');
        if (v) v.srcObject = null;
    }

    /**
     * Two resolved speakers are "the same" (no re-attach needed) when they
     * carry the same tile AND the same live track. A name-only speaker has
     * a null track, so a name-only A -> name-only B switch is detected by
     * the tile, and a video<->name-only switch by the (null) track.
     */
    _sameSpeaker(a, b) {
        return a && b && a.tile === b.tile && a.track === b.track;
    }

    _detach() {
        const o = this._overlay();
        if (!o) return;
        o.classList.remove('nameonly');
        o.classList.add('nospeaker');
        // Forget the attachment: the next _tick must re-attach (the off
        // path detaches without going through _tick's speaker branch).
        this._current = null;
        // Clear the srcObject so the video shows nothing.
        const v = this._tab.document.getElementById('speaker-video');
        if (v) v.srcObject = null;
        // Clear the name so a stale label never lingers (the off path
        // detaches without going through _tick's name sync).
        const nm = this._tab.document.getElementById('speaker-name');
        if (nm) nm.textContent = '';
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
}

window.SpeakerMirror = SpeakerMirror;
