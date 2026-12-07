/**
 * SpeakerMirror — the active-speaker video overlay in the dual-screen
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
 * The speaker is the first camera tile (DOM order) whose mic is not
 * muted and whose video carries a live video track (provisional rule —
 * dominant-speaker selection is deferred). With no such participant the
 * overlay shows "no active speaker".
 */
class SpeakerMirror {
    constructor(mirrorWin, options = {}) {
        this._tab = mirrorWin;
        this.tileSel = options.tileSel;
        this.cameraSel = options.cameraSel;
        this.micMutedSel = options.micMutedSel;
        this.tickMs = options.tickMs || 500;
        this._state = 'off';
        this._pc = null;
        this._mirrorPc = null;
        this._sender = null;
        this._remoteStream = null;
        this._timer = null;
        this._current = null;      // { tile, video, track } | null
        this._handshakes = 0;
        this._handshaking = false;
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

    /** Idempotent: stop the watcher, close both pcs, remove the overlay. */
    destroy() {
        if (this._timer) { clearInterval(this._timer); this._timer = null; }
        if (this._pc) { try { this._pc.close(); } catch (e) { /* already gone */ } this._pc = null; }
        if (this._mirrorPc) { try { this._mirrorPc.close(); } catch (e) { /* already gone */ } this._mirrorPc = null; }
        this._sender = null;
        this._current = null;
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
            '#speaker-overlay.nospeaker #speaker-nospeaker{display:flex;}';
        doc.head.appendChild(style);
        const o = doc.createElement('div');
        o.id = 'speaker-overlay';
        o.innerHTML = '<video id="speaker-video" autoplay muted playsinline></video>' +
                      '<div id="speaker-nospeaker">no active speaker</div>';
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
     * The speaker: first camera tile (DOM order) with an UNMUTED mic and
     * a live video track. A muted tile, or a camera tile without a usable
     * stream (dead/recycled), is not a speaker.
     */
    _resolveSpeaker() {
        const tiles = document.querySelectorAll(this.tileSel);
        for (const tile of tiles) {
            // The muted marker is the TILE itself (the live app sets
            // data-lk-audio-muted on the tile) — or a descendant marker.
            if (tile.matches(this.micMutedSel)
                || tile.querySelector(this.micMutedSel)) continue;
            const v = tile.querySelector(this.cameraSel);
            if (!v) continue;
            const track = this._videoTrack(v);
            if (track) return { tile: tile, video: v, track: track };
        }
        return null;
    }

    _applyState() {
        const o = this._overlay();
        if (!o) return;
        o.classList.remove('small', 'full');
        if (this._state === 'off') {
            this._detach();
            return;
        }
        o.classList.add(this._state);
        this._tick();              // do not wait for the next watcher tick
    }

    /** Re-resolve the speaker and attach/detach as needed. */
    _tick() {
        if (this._state === 'off' || !this._tab || this._tab.closed) return;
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
        if (this._sender) {
            this._sender.replaceTrack(null).catch(() => { /* closed */ });
        }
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
