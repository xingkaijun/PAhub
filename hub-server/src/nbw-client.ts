import { createKjxServiceTokenClient } from './kjx-auth-client.ts';

function serviceOrigin(raw: string, name: string) {
  const url = new URL(raw);
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error(`${name} requires an HTTPS or loopback HTTP origin`);
  }
  return url.origin;
}

export interface NbwClient {
  calendar(): Promise<unknown>;
  schedules(query: { hull: string } | { shipId: string }): Promise<unknown>;
}

/** Scopes PAhub needs on NB Workbench; requested explicitly so the grant never depends on defaults. */
export const NBW_SCOPES = 'calendar:read ship-schedules:read';
/** Largest upstream JSON body accepted (5000 ships / 4000 calendar rows fit comfortably). */
export const NBW_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export type NbwFailure = 'token' | 'network' | 'http' | 'invalid';

/**
 * Upstream failure. `status` is the NB Workbench HTTP status when there was one
 * (so a 400 can be told apart from an outage); `kind` says which step failed.
 */
export class NbwRequestError extends Error {
  constructor(message: string, readonly kind: NbwFailure, readonly status?: number) {
    super(message);
    this.name = 'NbwRequestError';
  }
}

async function readLimited(response: Response, limit: number): Promise<unknown> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel();
    throw new NbwRequestError('NB Workbench response is too large', 'invalid', response.status);
  }
  if (!response.body) throw new NbwRequestError('NB Workbench response is empty', 'invalid', response.status);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new NbwRequestError('NB Workbench response is too large', 'invalid', response.status);
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new NbwRequestError('NB Workbench returned invalid JSON', 'invalid', response.status);
  }
}

/** The directory client has a different audience; never reuse its cached token here. */
export function createNbwClient(
  env: NodeJS.ProcessEnv,
  send: typeof fetch = fetch,
  options: { log?: (message: string) => void; maxBytes?: number } = {},
): NbwClient | undefined {
  if (!env.NBW_SERVICE_URL?.trim()) return;
  const origin = serviceOrigin(env.NBW_SERVICE_URL, 'NBW_SERVICE_URL');
  const auth = serviceOrigin(env.KJX_INTERNAL_URL || 'http://127.0.0.1:8090', 'KJX_INTERNAL_URL');
  if (!env.KJX_CLIENT_ID || !env.KJX_CLIENT_SECRET) throw new Error('NBW_SERVICE_URL requires KJX service credentials');
  const log = options.log ?? (message => console.warn(message));
  const maxBytes = options.maxBytes ?? NBW_MAX_RESPONSE_BYTES;
  const timedFetch: typeof fetch = (url, init) => send(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(5000) });
  const tokens = createKjxServiceTokenClient({
    tokenUrl: auth + '/oauth/token', clientId: env.KJX_CLIENT_ID, clientSecret: env.KJX_CLIENT_SECRET,
    audience: 'nbworkshop', scope: NBW_SCOPES, fetch: timedFetch,
  });
  let requesting: Promise<string> | undefined;
  const token = async () => {
    requesting ??= tokens.getToken().finally(() => { requesting = undefined; });
    let value: string;
    try {
      value = await requesting;
    } catch (error) {
      throw new NbwRequestError(`KJX service token request failed: ${error instanceof Error ? error.message : String(error)}`, 'token');
    }
    if (typeof value !== 'string' || !value) throw new NbwRequestError('Missing service token', 'token');
    return value;
  };
  const get = async (resource: string, retried = false): Promise<unknown> => {
    const bearer = await token();
    let response: Response;
    try {
      response = await timedFetch(`${origin}/api/service/${resource}`, {
        headers: { Authorization: `Bearer ${bearer}`, Accept: 'application/json' },
      });
    } catch (error) {
      throw new NbwRequestError(`NB Workbench unreachable: ${error instanceof Error ? error.message : String(error)}`, 'network');
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) {
        // A rotated key or a grant/scope that just changed: drop the token so the next request re-grants.
        tokens.invalidate();
        log(`[nbw] NB Workbench rejected the service token (HTTP ${response.status}) for ${resource.split('?')[0]}; ` +
          `check that KJX grants ${env.KJX_CLIENT_ID} the scopes "${NBW_SCOPES}" for audience nbworkshop.`);
        if (response.status === 401 && !retried) return get(resource, true);
      }
      throw new NbwRequestError(`NB Workbench request failed: HTTP ${response.status}`, 'http', response.status);
    }
    return readLimited(response, maxBytes);
  };
  return {
    calendar: () => get('work-calendar'),
    schedules: query => get('ship-schedules?' + new URLSearchParams(query)),
  };
}
