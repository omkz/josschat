// @vitest-environment jsdom
/**
 * Admin dashboard panels (R6.14, R6.17, R7.7, R8.4, R8.6, R8.11, R8.13, R10.6).
 * MOCK: `client` is a labelled test fake with scripted results and call
 * counters; no API_Server runs here.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  AdminActionResult,
  AdminClient,
  AdminReportRow,
  AdminResult,
  AdminUserAction,
  AdminUserRow,
  DashboardStats,
} from './adminClient';
import AdminDashboard from './AdminDashboard.svelte';
import ReportsPanel from './ReportsPanel.svelte';
import UsersPanel from './UsersPanel.svelte';

const STATS: DashboardStats = {
  totalTesters: 3,
  onlineTesters: 1,
  searchingTesters: 0,
  activeMatches: 0,
  disabledTesters: 1,
  totalReports: 1,
};
const USER: AdminUserRow = {
  id: 'u1',
  email: 'tester@example.com',
  createdAt: '2025-01-01T00:00:00.000Z',
  status: 'enabled',
  online: false,
  attestation: { current: true },
};
const DISABLED_USER: AdminUserRow = { ...USER, id: 'u2', email: 'off@example.com', status: 'disabled' };
const REPORT: AdminReportRow = {
  id: 'r1',
  createdAt: '2025-01-02T00:00:00.000Z',
  reporter: { id: 'u9', email: 'reporter@example.com' },
  reported: { id: 'u1', email: 'tester@example.com', role: 'user', status: 'enabled' },
  matchId: 'm1',
  reason: 'rude',
};

interface Script {
  stats: () => Promise<AdminResult<{ stats: DashboardStats }>>;
  users: () => Promise<AdminResult<{ users: AdminUserRow[] }>>;
  reports: () => Promise<AdminResult<{ reports: AdminReportRow[] }>>;
  action: () => Promise<AdminActionResult<{ revokedSessions?: number }>>;
  create: () => Promise<AdminActionResult<{ id: string; email: string }>>;
}

function fakeClient(overrides: Partial<Script> = {}) {
  const script: Script = {
    stats: async () => ({ kind: 'ok', stats: STATS }),
    users: async () => ({ kind: 'ok', users: [USER, DISABLED_USER] }),
    reports: async () => ({ kind: 'ok', reports: [REPORT] }),
    action: async () => ({ kind: 'ok' }),
    create: async () => ({ kind: 'ok', id: 'u3', email: 'new@example.com' }),
    ...overrides,
  };
  const calls = { stats: 0, users: 0, reports: 0, actions: [] as [string, AdminUserAction][], create: 0 };
  const client: AdminClient = {
    getStats: () => {
      calls.stats += 1;
      return script.stats();
    },
    listUsers: () => {
      calls.users += 1;
      return script.users();
    },
    listReports: () => {
      calls.reports += 1;
      return script.reports();
    },
    runUserAction: (id, action) => {
      calls.actions.push([id, action]);
      return script.action();
    },
    createUser: () => {
      calls.create += 1;
      return script.create();
    },
  };
  return { client, calls };
}

let mounted: ReturnType<typeof mount> | null = null;
afterEach(() => {
  if (mounted) unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
  vi.useRealTimers();
});

/** Lets pending promises and Svelte effects settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  flushSync();
}

const button = (name: string): HTMLButtonElement => {
  const scope: ParentNode = document.querySelector('[role="dialog"]') ?? document;
  const el = Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find(
    (b) => b.textContent?.trim() === name || b.getAttribute('aria-label') === name,
  );
  if (!el) throw new Error(`no button ${name}`);
  return el;
};
const alertText = (): string =>
  Array.from(document.querySelectorAll('[role="alert"]'))
    .map((e) => e.textContent ?? '')
    .join(' ');
const dialog = (): HTMLElement | null => document.querySelector('[role="dialog"]');

const ME = { user: { id: 'a1', email: 'admin@example.com', role: 'admin' }, attestation: { current: true, termsVersion: 1 } };

function mountPanel(component: unknown, props: Record<string, unknown>): void {
  mounted = mount(component as Parameters<typeof mount>[0], { target: document.body, props });
}

describe('UsersPanel states', () => {
  it('shows loading, then the rows', async () => {
    let release: (r: Awaited<ReturnType<Script['users']>>) => void = () => undefined;
    const { client } = fakeClient({ users: () => new Promise((r) => (release = r)) });
    mountPanel(UsersPanel, { client, refreshAll: () => undefined, onSessionEnd: () => undefined });
    flushSync();
    expect(document.body.textContent).toContain('Loading users');
    release({ kind: 'ok', users: [USER] });
    await settle();
    expect(document.body.textContent).toContain('tester@example.com');
    expect(document.body.textContent).not.toContain('Loading users');
  });

  it('shows the empty state', async () => {
    const { client } = fakeClient({ users: async () => ({ kind: 'ok', users: [] }) });
    mountPanel(UsersPanel, { client, refreshAll: () => undefined, onSessionEnd: () => undefined });
    await settle();
    expect(document.body.textContent).toContain('No users found.');
  });

  it('shows an error with Retry that reloads', async () => {
    const { client, calls } = fakeClient({ users: async () => ({ kind: 'network-error' }) });
    mountPanel(UsersPanel, { client, refreshAll: () => undefined, onSessionEnd: () => undefined });
    await settle();
    expect(alertText()).toContain('Could not reach the server');
    button('Retry').click();
    await settle();
    expect(calls.users).toBe(2);
  });

  it('hands unauthorized and forbidden to onSessionEnd', async () => {
    const onSessionEnd = vi.fn();
    const { client } = fakeClient({ users: async () => ({ kind: 'forbidden' }) });
    mountPanel(UsersPanel, { client, refreshAll: () => undefined, onSessionEnd });
    await settle();
    expect(onSessionEnd).toHaveBeenCalledWith('forbidden');
  });
});

describe('ReportsPanel states', () => {
  it('shows loading, the report fields, then empty and error states', async () => {
    let release: (r: Awaited<ReturnType<Script['reports']>>) => void = () => undefined;
    const first = fakeClient({ reports: () => new Promise((r) => (release = r)) });
    mountPanel(ReportsPanel, { client: first.client, refreshAll: () => undefined, onSessionEnd: () => undefined });
    flushSync();
    expect(document.body.textContent).toContain('Loading reports');
    release({ kind: 'ok', reports: [REPORT] });
    await settle();
    const text = document.body.textContent ?? '';
    for (const part of ['reporter@example.com', 'tester@example.com', 'rude', 'm1', 'Enabled']) {
      expect(text).toContain(part);
    }
  });

  it('shows the empty state', async () => {
    const { client } = fakeClient({ reports: async () => ({ kind: 'ok', reports: [] }) });
    mountPanel(ReportsPanel, { client, refreshAll: () => undefined, onSessionEnd: () => undefined });
    await settle();
    expect(document.body.textContent).toContain('No reports.');
  });

  it('shows an error state', async () => {
    const { client } = fakeClient({ reports: async () => ({ kind: 'unexpected-response', status: 500 }) });
    mountPanel(ReportsPanel, { client, refreshAll: () => undefined, onSessionEnd: () => undefined });
    await settle();
    expect(alertText()).toContain('Something went wrong');
  });

  it.each([
    ['a disabled Tester', { ...REPORT.reported, status: 'disabled' as const }],
    ['an Administrator', { ...REPORT.reported, role: 'admin' }],
    ['an unknown role', { ...REPORT.reported, role: null }],
  ])('offers no disable action for %s', async (_name, reported) => {
    const { client } = fakeClient({ reports: async () => ({ kind: 'ok', reports: [{ ...REPORT, reported }] }) });
    mountPanel(ReportsPanel, { client, refreshAll: () => undefined, onSessionEnd: () => undefined });
    await settle();
    expect(document.body.textContent).not.toContain('Disable reported user');
  });
});

describe('ConfirmDialog in the panels', () => {
  it('cancel closes the dialog, returns focus to the trigger and sends nothing', async () => {
    const refreshAll = vi.fn();
    const { client, calls } = fakeClient();
    mountPanel(UsersPanel, { client, refreshAll, onSessionEnd: () => undefined });
    await settle();
    const trigger = button('Disable tester@example.com');
    trigger.focus();
    trigger.click();
    flushSync();
    expect(dialog()).not.toBeNull();
    expect(document.activeElement?.textContent).toBe('Cancel');
    button('Cancel').click();
    await settle();
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(calls.actions).toEqual([]);
    expect(refreshAll).not.toHaveBeenCalled();
  });

  it('Escape cancels and Tab stays inside the dialog', async () => {
    const { client, calls } = fakeClient();
    mountPanel(UsersPanel, { client, refreshAll: () => undefined, onSessionEnd: () => undefined });
    await settle();
    button('Revoke sessions of tester@example.com').click();
    flushSync();
    const confirm = button('Revoke sessions');
    confirm.focus();
    confirm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    expect(document.activeElement?.textContent).toBe('Cancel');
    document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle();
    expect(dialog()).toBeNull();
    expect(calls.actions).toEqual([]);
  });

  it('confirm sends the action once and calls refreshAll', async () => {
    const refreshAll = vi.fn();
    const { client, calls } = fakeClient();
    mountPanel(UsersPanel, { client, refreshAll, onSessionEnd: () => undefined });
    await settle();
    button('Disable tester@example.com').click();
    flushSync();
    button('Disable user').click();
    await settle();
    expect(calls.actions).toEqual([['u1', 'disable']]);
    expect(refreshAll).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeNull();
  });

  it('confirm in the Reports_Panel disables the reported Tester and calls refreshAll', async () => {
    const refreshAll = vi.fn();
    const { client, calls } = fakeClient();
    mountPanel(ReportsPanel, { client, refreshAll, onSessionEnd: () => undefined });
    await settle();
    const trigger = button('Disable reported user tester@example.com');
    trigger.click();
    flushSync();
    button('Cancel').click();
    await settle();
    expect(calls.actions).toEqual([]);
    trigger.click();
    flushSync();
    button('Disable user').click();
    await settle();
    expect(calls.actions).toEqual([['u1', 'disable']]);
    expect(refreshAll).toHaveBeenCalledTimes(1);
  });
});

describe('failed actions', () => {
  it('shows forbidden-target inline, does not refresh and does not end the session', async () => {
    const refreshAll = vi.fn();
    const onSessionEnd = vi.fn();
    const { client } = fakeClient({ action: async () => ({ kind: 'forbidden-target' }) });
    mountPanel(UsersPanel, { client, refreshAll, onSessionEnd });
    await settle();
    button('Enable off@example.com').click();
    await settle();
    expect(document.querySelector('.row-error')?.textContent).toContain('not a user');
    expect(refreshAll).not.toHaveBeenCalled();
    expect(onSessionEnd).not.toHaveBeenCalled();
  });

  it('shows forbidden-target inline on a report row', async () => {
    const refreshAll = vi.fn();
    const onSessionEnd = vi.fn();
    const { client } = fakeClient({ action: async () => ({ kind: 'forbidden-target' }) });
    mountPanel(ReportsPanel, { client, refreshAll, onSessionEnd });
    await settle();
    button('Disable reported user tester@example.com').click();
    flushSync();
    button('Disable user').click();
    await settle();
    expect(alertText()).toContain('not a user');
    expect(refreshAll).not.toHaveBeenCalled();
    expect(onSessionEnd).not.toHaveBeenCalled();
  });

  it('a failed create does not refresh', async () => {
    const refreshAll = vi.fn();
    const { client } = fakeClient({ create: async () => ({ kind: 'already-exists' }) });
    mountPanel(UsersPanel, { client, refreshAll, onSessionEnd: () => undefined });
    await settle();
    const email = document.querySelector<HTMLInputElement>('#create-email');
    const password = document.querySelector<HTMLInputElement>('#create-password');
    if (!email || !password) throw new Error('form missing');
    email.value = 'new@example.com';
    email.dispatchEvent(new Event('input', { bubbles: true }));
    password.value = 'a-long-enough-password';
    password.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    button('Create user').click();
    await settle();
    expect(document.body.textContent).toContain('already exists');
    expect(refreshAll).not.toHaveBeenCalled();
  });
});

describe('AdminDashboard refreshAll', () => {
  const mountDashboard = async (overrides: Partial<Script> = {}) => {
    const f = fakeClient(overrides);
    mountPanel(AdminDashboard, { me: ME, auth: { signOut: async () => ({ kind: 'ok' }) }, client: f.client });
    await settle();
    return f;
  };

  const fillCreate = async () => {
    const email = document.querySelector<HTMLInputElement>('#create-email');
    const password = document.querySelector<HTMLInputElement>('#create-password');
    if (!email || !password) throw new Error('form missing');
    email.value = 'new@example.com';
    email.dispatchEvent(new Event('input', { bubbles: true }));
    password.value = 'a-long-enough-password';
    password.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
  };

  const cases: readonly [string, () => Promise<void>][] = [
    ['create', async () => {
      await fillCreate();
      button('Create user').click();
    }],
    ['enable', async () => button('Enable off@example.com').click()],
    ['disable', async () => {
      button('Disable tester@example.com').click();
      flushSync();
      button('Disable user').click();
    }],
    ['revoke-sessions', async () => {
      button('Revoke sessions of tester@example.com').click();
      flushSync();
      button('Revoke sessions').click();
    }],
    ['disable-from-report', async () => {
      button('Disable reported user tester@example.com').click();
      flushSync();
      button('Disable user').click();
    }],
  ];

  it.each(cases)('repeats the Users, Reports and statistics requests once after a successful %s', async (_n, act) => {
    const { calls } = await mountDashboard({ action: async () => ({ kind: 'ok', revokedSessions: 2 }) });
    expect(calls).toMatchObject({ stats: 1, users: 1, reports: 1 });
    await act();
    await settle();
    expect(calls).toMatchObject({ stats: 2, users: 2, reports: 2 });
  });

  it.each(cases)('repeats nothing after a failed %s', async (_n, act) => {
    const { calls } = await mountDashboard({
      action: async () => ({ kind: 'network-error' }),
      create: async () => ({ kind: 'network-error' }),
    });
    await act();
    await settle();
    expect(calls).toMatchObject({ stats: 1, users: 1, reports: 1 });
  });

  it('keeps the statistics timer running after a forbidden-target error', async () => {
    vi.useFakeTimers();
    const f = fakeClient({ action: async () => ({ kind: 'forbidden-target' }) });
    mountPanel(AdminDashboard, { me: ME, auth: { signOut: async () => ({ kind: 'ok' }) }, client: f.client });
    await vi.advanceTimersByTimeAsync(0);
    button('Enable off@example.com').click();
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('.row-error')).not.toBeNull();
    expect(document.querySelector('#users-heading')).not.toBeNull();
    const before = f.calls.stats;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.calls.stats).toBe(before + 1);
  });

  it('ends the session view and stops the statistics timer on unauthorized', async () => {
    vi.useFakeTimers();
    const f = fakeClient({ action: async () => ({ kind: 'unauthorized' }) });
    mountPanel(AdminDashboard, { me: ME, auth: { signOut: async () => ({ kind: 'ok' }) }, client: f.client });
    await vi.advanceTimersByTimeAsync(0);
    button('Enable off@example.com').click();
    await vi.advanceTimersByTimeAsync(0);
    expect(document.body.textContent).toContain('Session ended');
    expect(document.querySelector('#users-heading')).toBeNull();
    const before = f.calls.stats;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.calls.stats).toBe(before);
  });

  it('shows Not authorized on forbidden from statistics', async () => {
    await mountDashboard({ stats: async () => ({ kind: 'forbidden' }) });
    expect(document.body.textContent).toContain('Not authorized');
  });
});

describe('Reduced_Motion (R8.11)', () => {
  const sources = import.meta.glob<string>('./*.svelte', { query: '?raw', import: 'default', eager: true });

  it('admin components declare no forced animation or transition overrides', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(0);
    for (const [path, source] of Object.entries(sources)) {
      expect(source, path).not.toMatch(/(animation|transition)[\w-]*\s*:[^;]*!important/);
    }
  });
});
