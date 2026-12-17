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

export interface ShimOptions {
  /** the first account, made when the local database has none */
  admin: { email: string; password: string };
  /** the path prefix to answer locally */
  prefix?: string;
}

export interface ShimCall { method: string; path: string; status: number; ms: number }

export function installShim({ admin, prefix = '/api/v1/' }: ShimOptions): { worker: Worker; ready: Promise<void>; log: ShimCall[] } {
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
  worker.postMessage({ type: 'init', admin });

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
    return new Response(m.status === 204 ? null : m.body, { status: m.status, headers: m.headers });
  };
  installXhr(prefix);
  return { worker, ready, log };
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
