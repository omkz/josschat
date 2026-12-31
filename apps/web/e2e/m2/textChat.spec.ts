/**
 * M6.1 text chat with MOCK MEDIA: two Testers exchange plain text and emoji on the
 * Chat_Channel of a real loopback Peer_Connection, and the history clears on Next.
 *
 * Camera and microphone are Chromium's MOCK devices. Gesture tracking is off, as in the
 * other M2 specs, to keep two headless contexts responsive. The Home_View has no
 * Throw_Button and the MOCK camera cannot perform the gesture combo, so the Fireball's
 * Interaction_Channel is checked by state: a test-only init script records every
 * DataChannel the page creates or receives (`window.__e2eChannels`), and the
 * Interaction_Channel must stay open next to the Chat_Channel. IME input and emoji
 * rendering are manual checks.
 */
import type { Browser, Page } from '@playwright/test';
import { M2_WEB_ORIGIN } from './support/environment';
import { expect, test, type TesterCredentials } from './support/testers';

const CONNECT_TIMEOUT = 45_000;

async function openTester(browser: Browser, tester: TesterCredentials): Promise<Page> {
  const context = await browser.newContext({ baseURL: M2_WEB_ORIGIN, permissions: ['camera', 'microphone'] });
  const page = await context.newPage();
  // Test-only probe: records the page's DataChannels without changing them.
  await page.addInitScript(() => {
    const seen: RTCDataChannel[] = [];
    (window as unknown as { __e2eChannels: RTCDataChannel[] }).__e2eChannels = seen;
    const Original = window.RTCPeerConnection;
    const create = Original.prototype.createDataChannel;
    Original.prototype.createDataChannel = function (this: RTCPeerConnection, ...args: Parameters<typeof create>) {
      const channel = create.apply(this, args);
      seen.push(channel);
      return channel;
    };
    window.RTCPeerConnection = class extends Original {
      constructor(...args: ConstructorParameters<typeof RTCPeerConnection>) {
        super(...args);
        this.addEventListener('datachannel', (event) => seen.push(event.channel));
      }
    };
  });
  await page.goto('/login');
  await page.getByLabel('Email').fill(tester.email);
  await page.getByLabel('Password').fill(tester.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL((url) => url.pathname === '/');
  const attest = page.getByRole('button', { name: 'I am 18 or older' });
  if (await attest.waitFor({ state: 'visible', timeout: 5_000 }).then(() => true, () => false)) await attest.click();
  await expect(page.getByTestId('chat-state')).toHaveText('Ready', { timeout: 15_000 });
  await control(page, 'Settings').click();
  const tracking = page.getByTestId('gesture-tracking-switch');
  if ((await tracking.getAttribute('aria-checked')) === 'true') await tracking.click();
  await page.getByRole('button', { name: 'Close settings' }).click();
  return page;
}

function control(page: Page, name: string) {
  return page.getByTestId('chat-controls').getByRole('button', { name, exact: true });
}

/** Label and state of every live DataChannel the page has seen. */
function channelStates(page: Page): Promise<Record<string, string>> {
  return page.evaluate(() => {
    const out: Record<string, string> = {};
    for (const c of (window as unknown as { __e2eChannels: RTCDataChannel[] }).__e2eChannels) {
      if (c.readyState !== 'closed') out[c.label] = c.readyState;
    }
    return out;
  });
}

function messages(page: Page) {
  return page.getByTestId('chat-messages').locator('li[data-from]');
}

async function send(page: Page, text: string): Promise<void> {
  const input = page.getByTestId('chat-input');
  await expect(input).toBeEnabled({ timeout: 20_000 });
  await input.fill(text);
  await input.press('Enter');
  await expect(input).toHaveValue('');
}

test.describe('M6.1 text chat with MOCK MEDIA', () => {
  test.setTimeout(180_000);

  test('two testers exchange text and emoji, the Fireball channel stays open, and the history clears on Next', async ({ browser, testers }) => {
    const alice = await openTester(browser, testers[0]);
    const bob = await openTester(browser, testers[1]);
    try {
      await control(alice, 'Start').click();
      await control(bob, 'Start').click();
      await Promise.all([alice, bob].map((p) => expect(p.getByTestId('chat-state')).toHaveText('Connected', { timeout: CONNECT_TIMEOUT })));

      await send(alice, 'Hello 👋🏽 <b>not bold</b>');
      await expect(messages(bob)).toHaveCount(1);
      await expect(messages(bob).first()).toHaveAttribute('data-from', 'partner');
      await expect(messages(bob).first().locator('.text')).toHaveText('Hello 👋🏽 <b>not bold</b>');
      await expect(bob.getByTestId('chat-messages').locator('b')).toHaveCount(0);

      await send(bob, '🎉🎉 hi!');
      await expect(messages(alice)).toHaveCount(2);
      await expect(messages(alice).nth(1).locator('.text')).toHaveText('🎉🎉 hi!');
      await expect(messages(alice).nth(0)).toHaveAttribute('data-from', 'self');

      // The Fireball's Interaction_Channel is open next to the Chat_Channel on both sides.
      for (const page of [alice, bob]) {
        await expect.poll(() => channelStates(page)).toEqual({ 'josschat-interaction': 'open', 'josschat-chat': 'open' });
      }
      // Next ends the Match: both histories clear.
      await control(alice, 'Next').click();
      await expect(messages(alice)).toHaveCount(0);
      await expect(messages(bob)).toHaveCount(0, { timeout: 15_000 });
    } finally {
      await alice.context().close();
      await bob.context().close();
    }
  });
});
