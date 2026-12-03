import { describe, expect, it } from 'vitest';
import { createApp } from './app';
import { loadConfig, type EnvSource } from './infrastructure/config';
import { createLogger } from './infrastructure/logger';

const ALLOWED = 'http://localhost:5173';
const TUNNEL_HOST = 'abc.tunnel.example.com';

const baseEnv: EnvSource = {
  NODE_ENV: 'development',
  JOSSCHAT_DATABASE_FILE: './data/test.db',
  BETTER_AUTH_SECRET: 'a'.repeat(40),
  JOSSCHAT_ALLOWED_ORIGINS: ALLOWED,
  JOSSCHAT_STUN_URLS: 'stun:stun.example.com:3478',
  JOSSCHAT_DEV_ALLOWED_HOSTS: TUNNEL_HOST,
};

function appFor(overrides: EnvSource = {}) {
  const config = loadConfig({ ...baseEnv, ...overrides });
  const logger = createLogger({ sink: () => undefined });
  return createApp({ config, logger });
}

function post(app: ReturnType<typeof appFor>, origin?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (origin !== undefined) headers['origin'] = origin;
  return app.request('/api/anything', { method: 'POST', headers, body: '{}' });
}

// No `/api` routes exist yet, so a request that passes the Origin guard reaches
// the not-found handler (404) while a rejected one gets 403.
describe('Origin guard on /api (R5.3, R16.2)', () => {
  it('rejects a state-changing request without an Origin header', async () => {
    const response = await post(appFor());
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'forbidden-origin' });
  });

  it.each(['http://evil.example.com', 'null', 'http://localhost:5174', `${ALLOWED}/`])(
    'rejects a disallowed origin %s',
    async (origin) => {
      expect((await post(appFor(), origin)).status).toBe(403);
    },
  );

  it.each(['PUT', 'PATCH', 'DELETE'])('rejects %s without an allowed origin', async (method) => {
    const response = await appFor().request('/api/anything', { method });
    expect(response.status).toBe(403);
  });

  it('lets an allowed origin through', async () => {
    expect((await post(appFor(), ALLOWED)).status).toBe(404);
  });

  it('lets GET through without an Origin header', async () => {
    expect((await appFor().request('/api/anything')).status).toBe(404);
  });

  it('accepts the https origin of a dev tunnel host in development', async () => {
    const app = appFor();
    expect((await post(app, `https://${TUNNEL_HOST}`)).status).toBe(404);
    expect((await post(app, `http://${TUNNEL_HOST}`)).status).toBe(403);
    expect((await post(app, `https://other.${TUNNEL_HOST}`)).status).toBe(403);
  });

  it('ignores dev tunnel hosts in test mode', async () => {
    const app = appFor({ NODE_ENV: 'test' });
    expect((await post(app, `https://${TUNNEL_HOST}`)).status).toBe(403);
    expect((await post(app, ALLOWED)).status).toBe(404);
  });

  it('ignores dev tunnel hosts in production', async () => {
    const app = appFor({
      NODE_ENV: 'production',
      JOSSCHAT_DATABASE_FILE: '/var/lib/josschat/test.db',
      HOST: '0.0.0.0',
      JOSSCHAT_ALLOWED_ORIGINS: 'https://chat.example.com',
    });
    expect((await post(app, `https://${TUNNEL_HOST}`)).status).toBe(403);
    expect((await post(app, 'https://chat.example.com')).status).toBe(404);
  });
});

describe('GET /healthz (render-blueprint R4.1, R4.2)', () => {
  it('returns 200 with an empty body without Origin header or authentication', async () => {
    const response = await appFor().request('/healthz');
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('');
    expect(response.headers.get('origin')).toBeNull();
  });
});
