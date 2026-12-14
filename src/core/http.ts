// Small helpers shared by the API clients.

export type FetchFn = typeof fetch;

export class HttpError extends Error {
  override name = 'HttpError';
  readonly status: number;
  readonly body: string;
  constructor(url: string, status: number, body: string) {
    super(`HTTP ${status} from ${url}${body ? `: ${body.slice(0, 200)}` : ''}`);
    this.status = status;
    this.body = body;
  }
}

/** True when the request never got an HTTP response (refused, DNS, timeout). */
export function isUnreachable(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return true;
  return err instanceof TypeError && err.message === 'fetch failed';
}

/** A short reason for an unreachable error, e.g. "ECONNREFUSED" or "timed out". */
export function unreachableReason(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return 'timed out';
  const cause = (err as { cause?: { code?: string; message?: string } }).cause;
  return cause?.code ?? cause?.message ?? err.message;
}

export async function getJson<T>(fetchFn: FetchFn, url: string, headers: Record<string, string>, timeoutMs: number): Promise<T> {
  const res = await fetchFn(url, { headers: { Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(timeoutMs) });
  const body = await res.text();
  if (!res.ok) throw new HttpError(url, res.status, body);
  return JSON.parse(body) as T;
}
