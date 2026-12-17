// Where one media file comes from. Two routes implement the same shape, so the composite recording, the clock and
// the lanes never ask which one they have (fauxneticien/plaid#12, "Two routes").
//
//   local:  a File the user picked or uploaded      -> object URL, read as a blob
//   remote: a link that expires (R2 presigned URL,  -> the link, renewed before it expires; read by range
//           or a Plaid server's documents.mediaLink)
//
// Identity is what caches (e.g. peaks in OPFS) are keyed on: never the URL, whose signature changes.

/**
 * @typedef {object} MediaFileSource
 * @property {string} name         - file name, for labels and matching
 * @property {() => Promise<string>} url  - a URL a media element can play now
 * @property {() => number | null} expiresAt  - ms since the epoch when url() stops working, or null
 * @property {(onUrl: (url: string) => void) => void} watch  - call onUrl with a fresh URL before the old one expires
 * @property {() => Promise<string>} identity  - stable key for caches
 * @property {() => void} close    - release what the source holds (object URL, timers)
 */

/** @implements {MediaFileSource} */
export class LocalFileSource {
  /** @param {File} file */
  constructor(file) {
    this.file = file;
    this.name = file.name;
    this.objectUrl = null;
  }

  async url() {
    this.objectUrl ??= URL.createObjectURL(this.file);
    return this.objectUrl;
  }

  expiresAt() { return null; }

  watch() {} // a local file never expires

  // Name, size and date plus a hash of the first MiB: cheap for a 1 GB file, and enough to tell files apart here.
  async identity() {
    const head = await this.file.slice(0, 1 << 20).arrayBuffer();
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', head));
    const hex = [...hash.slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('');
    return `${this.file.name}:${this.file.size}:${hex}`;
  }

  close() {
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
    this.objectUrl = null;
  }
}

/** @implements {MediaFileSource} */
export class RemoteLinkSource {
  /**
   * @param {object} opts
   * @param {string} opts.name
   * @param {() => Promise<{url: string, expiresAt?: number | null}>} opts.getLink - asks the server (or R2
   *   presigner) for a new link; the same shape as Plaid's `documents.mediaLink`
   * @param {string} [opts.identity] - a content hash known in advance (from the server); else the name is used
   * @param {number} [opts.marginMs] - renew this long before expiry (Plaid IGT uses 60 s)
   */
  constructor({ name, getLink, identity, marginMs = 60_000 }) {
    this.name = name;
    this.getLink = getLink;
    this.known = identity;
    this.marginMs = marginMs;
    this.link = null;
    this.timer = null;
    this.renewals = 0;
  }

  async url() {
    const fresh = this.link && (this.link.expiresAt == null || Date.now() < this.link.expiresAt - this.marginMs);
    if (!fresh) {
      this.link = await this.getLink();
      this.renewals++;
    }
    return this.link.url;
  }

  expiresAt() { return this.link?.expiresAt ?? null; }

  watch(onUrl) {
    clearTimeout(this.timer);
    const at = this.expiresAt();
    if (at == null) return;
    const wait = Math.max(0, at - this.marginMs - Date.now());
    this.timer = setTimeout(async () => {
      this.link = null;
      onUrl(await this.url());
      this.watch(onUrl);
    }, wait);
  }

  async identity() { return this.known ?? this.name; }

  close() { clearTimeout(this.timer); }
}
