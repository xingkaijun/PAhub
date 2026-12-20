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

/** The directory client has a different audience; never reuse its cached token here. */
export function createNbwClient(env: NodeJS.ProcessEnv, send: typeof fetch = fetch): NbwClient | undefined {
  if (!env.NBW_SERVICE_URL?.trim()) return;
  const origin = serviceOrigin(env.NBW_SERVICE_URL, 'NBW_SERVICE_URL');
  const auth = serviceOrigin(env.KJX_INTERNAL_URL || 'http://127.0.0.1:8090', 'KJX_INTERNAL_URL');
  if (!env.KJX_CLIENT_ID || !env.KJX_CLIENT_SECRET) throw new Error('NBW_SERVICE_URL requires KJX service credentials');
  const timedFetch: typeof fetch = (url, init) => send(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(5000) });
  const tokens = createKjxServiceTokenClient({
    tokenUrl: auth + '/oauth/token', clientId: env.KJX_CLIENT_ID, clientSecret: env.KJX_CLIENT_SECRET,
    audience: 'nbworkshop', fetch: timedFetch,
  });
  let requesting: Promise<string> | undefined;
  const get = async (resource: string): Promise<unknown> => {
    requesting ??= tokens.getToken().finally(() => { requesting = undefined; });
    const token = await requesting;
    if (typeof token !== 'string' || !token) throw new Error('Missing service token');
    const response = await timedFetch(`${origin}/api/service/${resource}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('NB Workbench request failed');
    }
    return response.json();
  };
  return {
    calendar: () => get('work-calendar'),
    schedules: query => get('ship-schedules?' + new URLSearchParams(query)),
  };
}
