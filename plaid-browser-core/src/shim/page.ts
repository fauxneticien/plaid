/**
 * The page side of the browser backend: stock apps call `fetch('/api/v1/...')` as they would against a real core
 * (plaid-client-js speaks plain HTTP). This shim takes those calls and hands them to the backend worker
 * (src/plaid/server/worker.ts), so the client and the apps stay unchanged. Every other request goes to the
 * network as before.
 *
 * plaid-client-js sends uploads with progress through XMLHttpRequest, so that is taken too (`LocalXhr`): an
 * /api/v1/ request goes through the same path, and any other is a plain XMLHttpRequest.
 *
 * Not yet: streamed event responses.
 */

import { opfsFiles } from '../adapters/opfs-files.ts';

export interface ShimOptions {
  /** the first account, made when the local database has none */
  admin: { email: string; password: string };
  /** the path prefix to answer locally */
  prefix?: string;
  /** a seed folder's URL (scripts/make-seed.ts), loaded when this origin has no database yet */
  seed?: string;
}

export interface ShimCall { method: string; path: string; status: number; ms: number }

export function installShim({ admin, prefix = '/api/v1/', seed }: ShimOptions): { worker: Worker; ready: Promise<void>; log: ShimCall[] } {
  /** every call answered locally, for tests and the stock take */
  const log: ShimCall[] = [];
  const worker = new Worker(new URL('../plaid/server/worker.ts', import.meta.url), { type: 'module' });
  const pending = new Map<number, (m: any) => void>();
  let next = 1;
  const ready = new Promise<void>((resolve, reject) => {
    worker.addEventListener('message', ({ data: m }) => {
      if (m.type === 'ready') resolve();
      else if (m.type === 'failed') reject(new Error(m.message));
      else if (m.type === 'response') {
        pending.get(m.id)?.(m);
        pending.delete(m.id);
      }
    });
  });
  worker.postMessage({ type: 'init', admin, seed: seed ? new URL(seed, location.href).href : undefined });

  const networkFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== location.origin || !url.pathname.startsWith(prefix)) return networkFetch(input, init);
    const body = ['GET', 'HEAD'].includes(request.method) ? null : await request.arrayBuffer();
    const id = next++;
    const t0 = performance.now();
    const answer = new Promise<any>((resolve) => pending.set(id, resolve));
    worker.postMessage({ type: 'request', id, method: request.method, url: request.url, headers: [...request.headers], body },
      body ? [body] : []);
    const m = await answer;
    log.push({ method: request.method, path: url.pathname + url.search, status: m.status, ms: Math.round(performance.now() - t0) });
    if (m.status === 200 && /\/documents\/[^/]+\/media\/link$/.test(url.pathname)) return mediaLink(m);
    return new Response(m.status === 204 ? null : m.body, { status: m.status, headers: m.headers });
  };
  installXhr(prefix);
  installMediaSrc();
  return { worker, ready, log };
}

/**
 * A media link, made playable. A media element's request is no fetch, so it never reaches the worker, and the
 * client puts its base URL in front of the link's url, so the link can't simply carry an object URL. The link keeps
 * the core's form (a path under /api/v1/); here the file it names (`file`, a path in the files adapter) is opened in
 * OPFS (read lazily by the browser, no copy) and its object URL is kept against that link, and setting a media
 * element's src to the link (property or attribute) sets the object URL instead (`installMediaSrc`).
 * ILLUSION: the core serves the bytes itself, with ranges, to any client holding the link.
 */
const objectUrls = new Map<string, string>();
async function mediaLink(m: { status: number; headers: [string, string][]; body: ArrayBuffer }): Promise<Response> {
  const link = JSON.parse(new TextDecoder().decode(m.body));
  const at = new URL(link.url, location.href).pathname + new URL(link.url, location.href).search;
  if (!objectUrls.has(at)) {
    const file = await opfsFiles().get(link.file);
    if (!file) return new Response(JSON.stringify({ error: 'Recording not found' }), { status: 404 });
    objectUrls.set(at, URL.createObjectURL(file));
  }
  return new Response(JSON.stringify({ url: link.url, expiresAt: link.expiresAt }), { status: 200, headers: m.headers });
}

/** The object URL standing in for a media link, if `value` is one. */
export function playableUrl(value: string): string {
  try {
    const u = new URL(value, location.href);
    return (u.origin === location.origin && objectUrls.get(u.pathname + u.search)) || value;
  } catch {
    return value;
  }
}

function installMediaSrc() {
  const proto = HTMLMediaElement.prototype;
  const src = Object.getOwnPropertyDescriptor(proto, 'src')!;
  Object.defineProperty(proto, 'src', { ...src, set(v: string) { src.set!.call(this, playableUrl(String(v))); } });
  const setAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name: string, value: string) {
    if (this instanceof HTMLMediaElement && name.toLowerCase() === 'src') value = playableUrl(String(value));
    return setAttribute.call(this, name, value);
  };
}

/**
 * XMLHttpRequest for /api/v1/ requests, answered through the shimmed fetch. Only what plaid-client-js's xhrSend
 * uses is done: open, setRequestHeader, send, abort, upload.onprogress (once, when the body has been handed over),
 * onload / onerror / onabort, status, response (arraybuffer), getAllResponseHeaders.
 */
function installXhr(prefix: string) {
  const Real = globalThis.XMLHttpRequest;
  if (!Real) return;
  class LocalXhr extends Real {
    #local: { method: string; url: string; headers: Record<string, string>; abort: AbortController } | null = null;
    #answer: { status: number; headers: Headers; body: ArrayBuffer } | null = null;
    open(method: string, url: string | URL, ...rest: unknown[]) {
      const u = new URL(url, location.href);
      if (u.origin === location.origin && u.pathname.startsWith(prefix)) {
        this.#local = { method, url: u.href, headers: {}, abort: new AbortController() };
        return;
      }
      (super.open as any)(method, url, ...rest);
    }
    setRequestHeader(name: string, value: string) {
      if (this.#local) this.#local.headers[name] = value;
      else super.setRequestHeader(name, value);
    }
    send(body?: Document | XMLHttpRequestBodyInit | null) {
      const local = this.#local;
      if (!local) return super.send(body);
      const size = body instanceof Blob ? body.size : body instanceof ArrayBuffer ? body.byteLength : null;
      const fire = (type: string, init: ProgressEventInit = {}) => {
        const e = new ProgressEvent(type, init);
        this.dispatchEvent(e);
      };
      fetch(local.url, { method: local.method, headers: local.headers, body: body as BodyInit, signal: local.abort.signal })
        .then(async (res) => {
          if (size != null) {
            const p = { loaded: size, total: size, lengthComputable: true };
            this.upload.dispatchEvent(new ProgressEvent('progress', p));
          }
          this.#answer = { status: res.status, headers: res.headers, body: await res.arrayBuffer() };
          fire('load');
          fire('loadend');
        }, (e) => {
          fire(e?.name === 'AbortError' ? 'abort' : 'error');
          fire('loadend');
        });
    }
    abort() {
      if (this.#local) this.#local.abort.abort();
      else super.abort();
    }
    get status() { return this.#local ? (this.#answer?.status ?? 0) : super.status; }
    get readyState() { return this.#local ? (this.#answer ? 4 : 1) : super.readyState; }
    get response() { return this.#local ? (this.#answer?.body ?? null) : super.response; }
    getAllResponseHeaders() {
      if (!this.#local) return super.getAllResponseHeaders();
      return this.#answer ? [...this.#answer.headers].map(([k, v]) => `${k}: ${v}`).join('\r\n') : '';
    }
  }
  globalThis.XMLHttpRequest = LocalXhr as typeof XMLHttpRequest;
}
