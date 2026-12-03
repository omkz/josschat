import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';
import {
  ConfigError,
  DEFAULT_HOST,
  DEFAULT_PORT,
  loadConfig,
  loadConfigOrExit,
  parseRuntimeMode,
  validateDatabaseFilePath,
  type EnvSource,
} from './config';

const AUTH_SECRET = 'a'.repeat(32) + '-auth-secret-value';
const TURN_SECRET = 'turn-shared-secret-value';
// Absolute so production-mode cases pass the Database_File path rule.
const DATABASE_FILE = join(tmpdir(), 'josschat-config-test', 'josschat.db');

const validEnv: EnvSource = {
  NODE_ENV: 'development',
  JOSSCHAT_DATABASE_FILE: DATABASE_FILE,
  BETTER_AUTH_SECRET: AUTH_SECRET,
  JOSSCHAT_ALLOWED_ORIGINS: 'http://localhost:5173',
  JOSSCHAT_STUN_URLS: 'stun:stun.example.com:3478',
};

function configError(env: EnvSource): ConfigError {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return error;
    throw error;
  }
  throw new Error('expected loadConfig to throw ConfigError');
}

describe('loadConfig', () => {
  it('returns a typed config with defaults for HOST and PORT', () => {
    const config = loadConfig(validEnv);
    expect(config).toEqual({
      mode: 'development',
      databaseFile: DATABASE_FILE,
      betterAuthSecret: AUTH_SECRET,
      allowedOrigins: ['http://localhost:5173'],
      devAllowedHosts: [],
      trustedProxies: ['127.0.0.1', '::1'],
      stunUrls: ['stun:stun.example.com:3478'],
      turn: null,
      cloudflareTurn: null,
      host: DEFAULT_HOST,
      port: DEFAULT_PORT,
    });
    expect(Object.isFrozen(config)).toBe(true);
  });

  it('parses lists, tunnel hosts, TURN and listen address', () => {
    const config = loadConfig({
      ...validEnv,
      JOSSCHAT_ALLOWED_ORIGINS: ' http://localhost:5173 , http://127.0.0.1:5173 ',
      JOSSCHAT_DEV_ALLOWED_HOSTS: 'Abc.Tunnel.example.com',
      JOSSCHAT_STUN_URLS: 'stun:a.example.com,stuns:[::1]:5349',
      JOSSCHAT_TURN_URLS: 'turn:turn.example.com:3478?transport=udp,turns:turn.example.com:5349',
      JOSSCHAT_TURN_SHARED_SECRET: TURN_SECRET,
      HOST: '::1',
      PORT: '9000',
    });
    expect(config.allowedOrigins).toEqual(['http://localhost:5173', 'http://127.0.0.1:5173']);
    expect(config.devAllowedHosts).toEqual(['abc.tunnel.example.com']);
    expect(config.stunUrls).toEqual(['stun:a.example.com', 'stuns:[::1]:5349']);
    expect(config.turn).toEqual({
      urls: ['turn:turn.example.com:3478?transport=udp', 'turns:turn.example.com:5349'],
      sharedSecret: TURN_SECRET,
    });
    expect(config.host).toBe('::1');
    expect(config.port).toBe(9000);
  });

  it('trusts loopback proxies by default only in development', () => {
    expect(loadConfig(validEnv).trustedProxies).toEqual(['127.0.0.1', '::1']);
    expect(loadConfig({ ...validEnv, NODE_ENV: 'test' }).trustedProxies).toEqual([]);
    expect(loadConfig({ ...validEnv, NODE_ENV: 'production' }).trustedProxies).toEqual([]);
  });

  it('parses and normalizes JOSSCHAT_TRUSTED_PROXIES', () => {
    const config = loadConfig({
      ...validEnv,
      NODE_ENV: 'production',
      JOSSCHAT_TRUSTED_PROXIES: ' 10.0.0.2 , ::FFFF:10.0.0.3, FD00::1 ',
    });
    expect(config.trustedProxies).toEqual(['10.0.0.2', '10.0.0.3', 'fd00::1']);
  });

  it.each(['10.0.0.0/8', '10.0.0.2:80', 'proxy.example.com', '[::1]'])(
    'rejects trusted proxy entry %s without echoing it',
    (entry) => {
      const error = configError({ ...validEnv, JOSSCHAT_TRUSTED_PROXIES: entry });
      expect(error.variables).toEqual(['JOSSCHAT_TRUSTED_PROXIES']);
      expect(error.message).not.toContain(entry);
    },
  );

  it('names every missing required variable', () => {
    const error = configError({});
    expect(error.variables).toEqual([
      'JOSSCHAT_DATABASE_FILE',
      'BETTER_AUTH_SECRET',
      'JOSSCHAT_ALLOWED_ORIGINS',
      'JOSSCHAT_STUN_URLS',
    ]);
    for (const variable of error.variables) expect(error.message).toContain(variable);
  });

  it('treats an unset NODE_ENV as production and rejects unknown modes', () => {
    expect(loadConfig({ ...validEnv, NODE_ENV: undefined, HOST: '0.0.0.0' }).mode).toBe('production');
    expect(configError({ ...validEnv, NODE_ENV: 'staging' }).variables).toEqual(['NODE_ENV']);
  });

  it('rejects a relative JOSSCHAT_DATABASE_FILE in production, including unset NODE_ENV', () => {
    for (const mode of ['production', undefined]) {
      const error = configError({
        ...validEnv,
        NODE_ENV: mode,
        HOST: '0.0.0.0',
        JOSSCHAT_DATABASE_FILE: './data/secret-dir/josschat.db',
      });
      expect(error.variables).toEqual(['JOSSCHAT_DATABASE_FILE']);
      expect(error.message).not.toContain('secret-dir');
    }
  });

  it('accepts a relative JOSSCHAT_DATABASE_FILE in development and test', () => {
    for (const mode of ['development', 'test']) {
      expect(loadConfig({ ...validEnv, NODE_ENV: mode, JOSSCHAT_DATABASE_FILE: './data/josschat.db' }).databaseFile).toBe(
        './data/josschat.db',
      );
    }
  });

  it('parseRuntimeMode fails closed to production and rejects unknown values', () => {
    expect(parseRuntimeMode(undefined)).toBe('production');
    expect(parseRuntimeMode('  ')).toBe('production');
    expect(parseRuntimeMode(' development ')).toBe('development');
    expect(parseRuntimeMode('staging')).toBeNull();
  });

  it('validateDatabaseFilePath names only the variable', () => {
    expect(validateDatabaseFilePath('production', 'rel/x.db')).toEqual({
      variable: 'JOSSCHAT_DATABASE_FILE',
      problem: 'must be an absolute path in production',
    });
    expect(validateDatabaseFilePath('production', DATABASE_FILE)).toBeNull();
    expect(validateDatabaseFilePath('development', 'rel/x.db')).toBeNull();
  });

  it.each([
    ['BETTER_AUTH_SECRET', { BETTER_AUTH_SECRET: 'short-secret-value' }],
    ['JOSSCHAT_ALLOWED_ORIGINS', { JOSSCHAT_ALLOWED_ORIGINS: 'http://localhost:5173/' }],
    ['JOSSCHAT_ALLOWED_ORIGINS', { JOSSCHAT_ALLOWED_ORIGINS: 'ftp://localhost:5173' }],
    ['JOSSCHAT_ALLOWED_ORIGINS', { NODE_ENV: 'production', HOST: '0.0.0.0', JOSSCHAT_ALLOWED_ORIGINS: 'http://chat.example.com' }],
    ['JOSSCHAT_DEV_ALLOWED_HOSTS', { JOSSCHAT_DEV_ALLOWED_HOSTS: '*.example.com' }],
    ['JOSSCHAT_DEV_ALLOWED_HOSTS', { JOSSCHAT_DEV_ALLOWED_HOSTS: 'https://abc.example.com' }],
    ['JOSSCHAT_STUN_URLS', { JOSSCHAT_STUN_URLS: 'turn:stun.example.com' }],
    ['JOSSCHAT_STUN_URLS', { JOSSCHAT_STUN_URLS: 'stun:stun.example.com:70000' }],
    ['JOSSCHAT_TURN_URLS', { JOSSCHAT_TURN_URLS: 'http://turn.example.com', JOSSCHAT_TURN_SHARED_SECRET: TURN_SECRET }],
    ['JOSSCHAT_TURN_URLS', { JOSSCHAT_TURN_SHARED_SECRET: TURN_SECRET }],
    ['JOSSCHAT_TURN_SHARED_SECRET', { JOSSCHAT_TURN_URLS: 'turn:turn.example.com' }],
    ['JOSSCHAT_TURN_SHARED_SECRET', { JOSSCHAT_TURN_URLS: 'turn:turn.example.com', JOSSCHAT_TURN_SHARED_SECRET: 'short' }],
    ['HOST', { HOST: '0.0.0.0' }],
    ['PORT', { PORT: '0' }],
    ['PORT', { PORT: '80a' }],
  ] as const)('rejects an invalid %s', (variable, overrides) => {
    expect(configError({ ...validEnv, ...overrides }).variables).toEqual([variable]);
  });

  it('exits at startup naming the invalid variable without printing its value', () => {
    const leakedSecret = 'startup-secret-never-printed';
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit:${code}`);
    }) as typeof process.exit);
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(() =>
        loadConfigOrExit({ ...validEnv, BETTER_AUTH_SECRET: leakedSecret, JOSSCHAT_STUN_URLS: undefined }),
      ).toThrow('exit:1');
      expect(exit).toHaveBeenCalledWith(1);
      const printed = stderr.mock.calls.flat().join('\n');
      expect(printed).toContain('BETTER_AUTH_SECRET');
      expect(printed).toContain('JOSSCHAT_STUN_URLS');
      expect(printed).not.toContain(leakedSecret);
    } finally {
      exit.mockRestore();
      stderr.mockRestore();
    }
  });

  it('never prints the values it read', () => {
    const leakedSecret = 'do-not-print-this-secret';
    const leakedTurn = 'turn-secret-shh';
    const error = configError({
      ...validEnv,
      BETTER_AUTH_SECRET: leakedSecret,
      JOSSCHAT_TURN_URLS: 'turn:turn.example.com',
      JOSSCHAT_TURN_SHARED_SECRET: leakedTurn,
      JOSSCHAT_ALLOWED_ORIGINS: 'http://leaky-origin.example/path',
      PORT: '123456',
    });
    expect(error.variables).toEqual([
      'BETTER_AUTH_SECRET',
      'JOSSCHAT_ALLOWED_ORIGINS',
      'JOSSCHAT_TURN_SHARED_SECRET',
      'PORT',
    ]);
    for (const value of [leakedSecret, leakedTurn, 'leaky-origin', '123456']) {
      expect(error.message).not.toContain(value);
    }
  });

  describe('Cloudflare TURN', () => {
    const KEY_ID = 'cf-key-id-123';
    const TOKEN = 'cf-api-token-never-printed';

    it('parses both variables into cloudflareTurn', () => {
      const config = loadConfig({ ...validEnv, CLOUDFLARE_TURN_KEY_ID: KEY_ID, CLOUDFLARE_TURN_KEY_API_TOKEN: TOKEN });
      expect(config.cloudflareTurn).toEqual({ keyId: KEY_ID, apiToken: TOKEN });
      expect(config.turn).toBeNull();
    });

    it('treats blank values as unset', () => {
      const config = loadConfig({ ...validEnv, CLOUDFLARE_TURN_KEY_ID: ' ', CLOUDFLARE_TURN_KEY_API_TOKEN: '' });
      expect(config.cloudflareTurn).toBeNull();
    });

    it.each([
      ['CLOUDFLARE_TURN_KEY_API_TOKEN', { CLOUDFLARE_TURN_KEY_ID: KEY_ID }],
      ['CLOUDFLARE_TURN_KEY_ID', { CLOUDFLARE_TURN_KEY_API_TOKEN: TOKEN }],
      ['CLOUDFLARE_TURN_KEY_ID', { CLOUDFLARE_TURN_KEY_ID: 'bad/id?x', CLOUDFLARE_TURN_KEY_API_TOKEN: TOKEN }],
      ['CLOUDFLARE_TURN_KEY_API_TOKEN', { CLOUDFLARE_TURN_KEY_ID: KEY_ID, CLOUDFLARE_TURN_KEY_API_TOKEN: 'has space' }],
    ] as const)('fails closed naming %s', (variable, overrides) => {
      const error = configError({ ...validEnv, ...overrides });
      expect(error.variables).toEqual([variable]);
      expect(error.message).not.toContain(KEY_ID);
      expect(error.message).not.toContain(TOKEN);
      expect(error.message).not.toContain('has space');
    });

    it('fails closed when combined with coturn, naming the coturn variables only', () => {
      const error = configError({
        ...validEnv,
        CLOUDFLARE_TURN_KEY_ID: KEY_ID,
        CLOUDFLARE_TURN_KEY_API_TOKEN: TOKEN,
        JOSSCHAT_TURN_URLS: 'turn:turn.example.com',
        JOSSCHAT_TURN_SHARED_SECRET: TURN_SECRET,
      });
      expect(error.variables).toEqual(['JOSSCHAT_TURN_URLS', 'JOSSCHAT_TURN_SHARED_SECRET']);
      for (const value of [KEY_ID, TOKEN, TURN_SECRET]) expect(error.message).not.toContain(value);
    });
  });
});
