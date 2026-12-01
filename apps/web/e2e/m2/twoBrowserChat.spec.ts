/**
 * M2 two-browser random chat flow with MOCK MEDIA (Requirements 17.7, 6.2, 7.1, 7.2, 12.1).
 *
 * Two separate browser contexts (two Testers created at test time with random
 * passwords) run against the real API_Server, the real signaling WebSocket and
 * a real WebRTC Peer_Connection over loopback. Camera and microphone are
 * Chromium's MOCK MEDIA devices (synthetic pattern and tone), so this verifies
 * sign-in, attestation, matchmaking, signaling and the Chat_State flow, not
 * real-device media quality (Requirement 17.8).
 */
import { REMATCH_COOLDOWN_MS } from '@josschat/shared';
import type { Browser, Page } from '@playwright/test';
import { M2_WEB_ORIGIN } from './support/environment';
import { expect, test, type TesterCredentials } from './support/testers';

const STATE = {
  idle: 'Ready',
  searching: 'Searching for a partner',
  connected: 'Connected',
} as const;

/** Generous but bounded: covers match, ICE on loopback and the Rematch_Cooldown. */
const CONNECT_TIMEOUT = 45_000;

async function openTester(browser: Browser, tester: TesterCredentials): Promise<Page> {
  const context = await browser.newContext({
    baseURL: M2_WEB_ORIGIN,
    // MOCK MEDIA: grants the fake camera and microphone.
    permissions: ['camera', 'microphone'],
  });
  const page = await context.newPage();
  await page.goto('/login');
  await page.getByLabel('Email').fill(tester.email);
  await page.getByLabel('Password').fill(tester.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  // Since M2.5 sign-in lands on the single lobby view at `/`.
  await page.waitForURL((url) => url.pathname === '/');
  // The attestation gate appears only for a tester who has not attested yet.
  const attest = page.getByRole('button', { name: 'I am 18 or older' });
  const gateShown = await attest
    .waitFor({ state: 'visible', timeout: 5_000 })
    .then(() => true)
    .catch(() => false);
  if (gateShown) await attest.click();
  await expect(chatState(page)).toHaveText(STATE.idle, { timeout: 15_000 });
  // Headless Chromium renders on the CPU, and hand tracking in two contexts starves the main thread; this spec covers matchmaking and signaling, not tracking.
  await control(page, 'Settings').click();
  const tracking = page.getByTestId('gesture-tracking-switch');
  if ((await tracking.getAttribute('aria-checked')) === 'true') await tracking.click();
  await expect(tracking).toHaveAttribute('aria-checked', 'false');
  await page.getByRole('button', { name: 'Close settings' }).click();
  return page;
}

function chatState(page: Page) {
  return page.getByTestId('chat-state');
}

function control(page: Page, name: string) {
  return page.getByTestId('chat-controls').getByRole('button', { name, exact: true });
}

async function expectBoth(pages: readonly Page[], text: string, timeout = CONNECT_TIMEOUT): Promise<void> {
  await Promise.all(pages.map((page) => expect(chatState(page)).toHaveText(text, { timeout })));
}

test.describe('M2 random chat with MOCK MEDIA', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(240_000);

  test('MOCK MEDIA: two testers match, connect, Next, Stop and block', async ({ browser, testers }) => {
    const alice = await openTester(browser, testers[0]);
    const bob = await openTester(browser, testers[1]);
    const both = [alice, bob] as const;

    try {
      await test.step('Start: both match and reach connected (R6.2)', async () => {
        await control(alice, 'Start').click();
        await control(bob, 'Start').click();
        await expectBoth(both, STATE.connected);
      });

      await test.step('Next: both search again, then rematch after the cooldown (R7.1)', async () => {
        await control(alice, 'Next').click();
        await expectBoth(both, STATE.searching, 10_000);
        // Only two Testers exist, so they meet again once REMATCH_COOLDOWN_MS has passed.
        await expectBoth(both, STATE.connected, CONNECT_TIMEOUT + REMATCH_COOLDOWN_MS);
      });

      await test.step('Stop: the stopping tester is idle, the partner searches (R7.2)', async () => {
        await control(alice, 'Stop').click();
        await expect(chatState(alice)).toHaveText(STATE.idle, { timeout: 10_000 });
        await expect(chatState(bob)).toHaveText(STATE.searching, { timeout: 10_000 });
      });

      await test.step('Start again: rematch after the cooldown', async () => {
        await control(alice, 'Start').click();
        await expectBoth(both, STATE.connected, CONNECT_TIMEOUT + REMATCH_COOLDOWN_MS);
      });

      await test.step('Block: both search and are never matched again (R12.1)', async () => {
        await control(alice, 'Block partner').click();
        await alice.getByRole('button', { name: 'Block', exact: true }).click();
        await expectBoth(both, STATE.searching, 10_000);
        // Stay searching well past the Rematch_Cooldown: the Block excludes the pair.
        const until = Date.now() + REMATCH_COOLDOWN_MS + 5_000;
        while (Date.now() < until) {
          for (const page of both) await expect(chatState(page)).toHaveText(STATE.searching);
          await alice.waitForTimeout(500);
        }
      });

      await test.step('Stop both', async () => {
        await control(alice, 'Stop').click();
        await control(bob, 'Stop').click();
        await expectBoth(both, STATE.idle, 10_000);
      });
    } finally {
      await alice.context().close();
      await bob.context().close();
    }
  });
});
