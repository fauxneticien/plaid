/**
 * The page side of the browser backend: stock apps call `fetch('/api/v1/...')` as they would against a real core
 * (plaid-client-js speaks plain HTTP). This shim takes those calls and hands them to the backend worker
 * (src/plaid/server/worker.ts), so the client and the apps stay unchanged. Every other request goes to the
 * network as before.
 *
 * Not yet: XMLHttpRequest (plaid-client-js uses it for uploads with progress) and streamed event responses.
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
  return { worker, ready, log };
}
