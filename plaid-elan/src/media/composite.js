// A composite recording: several media elements (a master and followers, each with its own time origin) presented
// as one recording, through the part of HTMLMediaElement that Plaid IGT's player uses (pin 4c8fdf253,
// plaid-igt/src/components/documents/media/: MediaPlayer.jsx, Timeline.jsx, useMediaOperations.js). The UI keeps
// one `mediaRef` and doesn't know there are several files (fauxneticien/plaid#12).
//
// Time: the master's clock is the recording's. A file's time = recording time + its origin (ELAN's TIME_ORIGIN:
// where in the file the recording's 0 is). Followers are kept on the master's clock by rules from an earlier multi-file
// viewer (AMI meeting corpus): re-seek one only when it drifts past `driftLimit`, at most
// every `minFixMs`, and never while it is still seeking (else aborted range requests flood the server). A follower
// whose file has ended (AMI's videos end early) holds its last frame, paused.
//
// 'seeked' means every element has arrived, not just the master: Plaid's code reads currentTime after 'seeked'.

const FORWARDED = ['timeupdate', 'seeking', 'play', 'playing', 'pause', 'waiting', 'durationchange',
  'loadedmetadata', 'ratechange', 'ended', 'error'];

export class CompositeRecording extends EventTarget {
  /**
   * @param {object} opts
   * @param {HTMLMediaElement} opts.master
   * @param {number} [opts.masterOrigin]
   * @param {{id: string, el: HTMLMediaElement, origin?: number}[]} [opts.followers]
   * @param {number} [opts.driftLimit] - seconds a follower may be off before it is re-seeked (AMI viewer: 0.12)
   * @param {number} [opts.minFixMs] - at most one re-seek per follower in this many ms (AMI viewer: 500)
   * @param {number} [opts.tickMs] - how often followers are checked while playing
   */
  constructor({ master, masterOrigin = 0, followers = [], driftLimit = 0.12, minFixMs = 500, tickMs = 100 }) {
    super();
    this.master = master;
    this.masterOrigin = masterOrigin;
    this.followers = followers.map((f) => ({ origin: 0, lastFix: 0, fixes: 0, maxDrift: 0, ...f }));
    this.driftLimit = driftLimit;
    this.minFixMs = minFixMs;
    this.tickMs = tickMs;
    this.timer = null;
    this.pendingSeeks = 0;
    this.hold = null; // the recording's time while the master reloads (its own currentTime reads 0 then)
    this.pendingMasterUrl = null;
    for (const type of FORWARDED) {
      master.addEventListener(type, () => {
        if (this.hold != null && type !== 'error') return;
        this.dispatchEvent(new Event(type));
      });
    }
    // A renewed link waits for a natural break; if the old one fails first, swap at once.
    master.addEventListener('error', () => { if (this.pendingMasterUrl) this.reloadMaster(this.pendingMasterUrl); });
    master.addEventListener('play', () => this.startTicking());
    master.addEventListener('pause', () => {
      this.stopTicking();
      if (this.pendingMasterUrl && this.hold == null) this.reloadMaster(this.pendingMasterUrl);
      else this.alignAll();
    });
    master.addEventListener('ratechange', () => {
      for (const f of this.followers) f.el.playbackRate = master.playbackRate;
    });
  }

  // ---------- the HTMLMediaElement subset ----------
  get currentTime() { return this.hold ?? this.master.currentTime - this.masterOrigin; }
  set currentTime(t) { this.seekAll(t); }
  get duration() { return this.master.duration - this.masterOrigin; }
  get paused() { return this.hold != null ? !this.resumeAfterHold : this.master.paused; }
  get playbackRate() { return this.master.playbackRate; }
  set playbackRate(r) { this.master.playbackRate = r; } // followers copy it on 'ratechange'
  get volume() { return this.master.volume; }
  set volume(v) { this.master.volume = v; }
  get muted() { return this.master.muted; }
  set muted(m) { this.master.muted = m; }
  get buffered() { return this.master.buffered; } // master's own times; equal to the recording's when its origin is 0
  get seeking() { return this.pendingSeeks > 0; }
  get readyState() { return Math.min(this.master.readyState, ...this.followers.map((f) => f.el.readyState)); }
  get videoWidth() { return this.firstVideo()?.videoWidth ?? 0; }
  get videoHeight() { return this.firstVideo()?.videoHeight ?? 0; }

  async play() {
    const t = this.currentTime;
    const started = this.master.play();
    for (const f of this.followers) if (this.inRange(f, t)) f.el.play().catch(() => {});
    return started;
  }

  pause() {
    this.master.pause();
    for (const f of this.followers) f.el.pause();
  }

  // ---------- beyond the subset ----------
  /** Play [begin, end) and pause at end; resolves with how far past `end` it stopped (s). */
  playRange(begin, end) {
    return new Promise((resolve) => {
      const stop = () => {
        if (this.currentTime < end - 0.002 && !this.paused) return void (this.rangeTimer = setTimeout(stop, 5));
        this.pause();
        resolve(this.currentTime - end);
      };
      const go = async () => {
        this.removeEventListener('seeked', go);
        await this.play();
        const wait = ((end - this.currentTime) / this.playbackRate) * 1000 - 30;
        this.rangeTimer = setTimeout(stop, Math.max(0, wait));
      };
      clearTimeout(this.rangeTimer);
      this.addEventListener('seeked', go);
      this.currentTime = begin;
    });
  }

  /**
   * Use a renewed link for one element without losing the recording's position or play state.
   * A follower switches at once (the drift rules pull it back in). The master switches at the next pause or seek,
   * or at once if paused, or if its old link fails first (a range request after expiry).
   */
  swapSource(el, url) {
    if (el === this.master) {
      if (this.master.paused && this.hold == null) this.reloadMaster(url);
      else this.pendingMasterUrl = url;
      return;
    }
    const f = this.followers.find((x) => x.el === el);
    // until it is back at the recording's time, a reloading follower reads 0: leave it out of ticks and drift
    f.swapping = true;
    el.addEventListener('seeked', () => { f.swapping = false; }, { once: true });
    el.addEventListener('loadedmetadata', () => {
      el.currentTime = this.fileTime(f, this.currentTime);
      if (!this.paused && this.inRange(f, this.currentTime)) el.play().catch(() => {});
    }, { once: true });
    el.src = url;
  }

  reloadMaster(url) {
    this.pendingMasterUrl = null;
    const t = this.currentTime;
    this.resumeAfterHold = !this.master.paused || (this.hold != null && this.resumeAfterHold);
    this.hold = t;
    this.stopTicking();
    for (const f of this.followers) f.el.pause();
    this.master.addEventListener('loadedmetadata', () => {
      this.master.addEventListener('seeked', () => {
        const resume = this.resumeAfterHold;
        this.hold = null;
        this.masterReloads = (this.masterReloads ?? 0) + 1;
        if (resume) this.play();
        else this.alignAll();
      }, { once: true });
      this.master.currentTime = t + this.masterOrigin;
    }, { once: true });
    this.master.src = url;
  }

  /** Per follower: largest drift seen (s) and re-seeks since the last reset. */
  driftStats() {
    return this.followers.map((f) => ({ id: f.id, maxDrift: f.maxDrift, fixes: f.fixes }));
  }

  resetStats() { for (const f of this.followers) { f.maxDrift = 0; f.fixes = 0; } }

  /** Current drift of each follower that is in range (s, positive = ahead of the master). */
  drifts() {
    const t = this.currentTime;
    return this.followers.filter((f) => this.inRange(f, t) && !f.swapping && !f.el.seeking && f.el.readyState >= 1)
      .map((f) => ({ id: f.id, drift: f.el.currentTime - this.fileTime(f, t) }));
  }

  // ---------- internals ----------
  fileTime(f, t) { return t + f.origin; }
  inRange(f, t) { const ft = this.fileTime(f, t); return ft >= 0 && !(ft >= f.el.duration - 0.05); }
  firstVideo() {
    return [this.master, ...this.followers.map((f) => f.el)].find((el) => el instanceof HTMLVideoElement);
  }

  seekAll(t) {
    // a pending renewed link for the master is applied by this seek: the master reloads straight at t
    const url = this.hold == null ? this.pendingMasterUrl : null;
    this.pendingMasterUrl = null;
    const els = [[this.master, t + this.masterOrigin],
      ...this.followers.map((f) => [f.el, Math.min(Math.max(0, this.fileTime(f, t)), (f.el.duration || Infinity) - 0.05)])];
    this.pendingSeeks += els.length;
    const done = () => {
      this.pendingSeeks--;
      if (this.pendingSeeks === 0) this.dispatchEvent(new Event('seeked'));
    };
    for (const [el, target] of els) {
      if (el === this.master && url) {
        this.resumeAfterHold = !this.master.paused;
        this.hold = t;
        this.master.addEventListener('loadedmetadata', () => {
          this.master.addEventListener('seeked', () => {
            this.hold = null;
            this.masterReloads = (this.masterReloads ?? 0) + 1;
            if (this.resumeAfterHold) this.master.play().catch(() => {});
            done();
          }, { once: true });
          this.master.currentTime = target;
        }, { once: true });
        this.master.src = url;
        continue;
      }
      el.addEventListener('seeked', done, { once: true });
      el.currentTime = target;
    }
    for (const f of this.followers) if (!this.inRange(f, t)) f.el.pause();
  }

  alignAll() {
    const t = this.currentTime;
    for (const f of this.followers) {
      if (f.el.seeking || f.el.readyState < 1) continue;
      const target = this.fileTime(f, t);
      if (this.inRange(f, t) && Math.abs(f.el.currentTime - target) > 0.001) f.el.currentTime = target;
    }
  }

  startTicking() {
    clearInterval(this.timer);
    this.timer = setInterval(() => this.tick(), this.tickMs);
  }

  stopTicking() { clearInterval(this.timer); this.timer = null; }

  tick() {
    if (this.master.paused || this.master.seeking) return;
    const t = this.currentTime;
    const now = performance.now();
    for (const f of this.followers) {
      const el = f.el;
      if (!this.inRange(f, t)) { if (!el.paused) el.pause(); continue; }
      if (el.paused) el.play().catch(() => {});
      if (f.swapping || el.seeking || el.readyState < 1) continue;
      const drift = el.currentTime - this.fileTime(f, t);
      f.maxDrift = Math.max(f.maxDrift, Math.abs(drift));
      if (Math.abs(drift) > this.driftLimit && now - f.lastFix >= this.minFixMs) {
        f.lastFix = now;
        f.fixes++;
        el.currentTime = this.fileTime(f, t);
      }
    }
  }
}
