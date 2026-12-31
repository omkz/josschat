/**
 * M4.3 design "Video_Frame_Clock" Phase 1 check, SYNTHETIC: on Chrome Linux,
 * does the camera's `requestVideoFrameCallback` run before the
 * `requestAnimationFrame` callbacks of the same rendering update? If it does,
 * the tick reads the frame that is current for it; if not, a Video_Frame
 * can reach the loop one tick late. Logs the observed order; it asserts only
 * that both callbacks fired, because the order is the finding.
 */
import { expect, test } from '@playwright/test';
import { blockModelAssets, saveResult, startPlaygroundCamera } from './support';

test('logs the rVFC and rAF callback order for the camera video', async ({ page }, testInfo) => {
  await blockModelAssets(page);
  await startPlaygroundCamera(page);
  const result = await page.evaluate(
    () =>
      new Promise<{ frames: number; videoCallbacks: number; beforeRafSameUpdate: number; afterRaf: number; samples: string[] }>((resolve) => {
        const video = [...document.querySelectorAll('video')].find((v) => v.srcObject !== null);
        if (!video) throw new Error('no camera video');
        const events: { type: 'rvfc' | 'raf'; now: number }[] = [];
        let frames = 0;
        const onVideo = (now: number) => {
          events.push({ type: 'rvfc', now });
          video.requestVideoFrameCallback(onVideo);
        };
        video.requestVideoFrameCallback(onVideo);
        const onRaf = (now: number) => {
          events.push({ type: 'raf', now });
          frames += 1;
          if (frames < 180) requestAnimationFrame(onRaf);
          else {
            // An rVFC event whose `now` equals the next rAF `now` ran in the same rendering update, before rAF.
            let before = 0;
            let after = 0;
            let videoCallbacks = 0;
            for (let i = 0; i < events.length; i++) {
              const e = events[i]!;
              if (e.type !== 'rvfc') continue;
              videoCallbacks += 1;
              const nextRaf = events.slice(i + 1).find((x) => x.type === 'raf');
              if (nextRaf && nextRaf.now === e.now) before += 1;
              else after += 1;
            }
            resolve({
              frames,
              videoCallbacks,
              beforeRafSameUpdate: before,
              afterRaf: after,
              samples: events.slice(0, 24).map((x) => `${x.type}@${x.now.toFixed(1)}`),
            });
          }
        };
        requestAnimationFrame(onRaf);
      }),
  );
  await saveResult(testInfo, 'callback-order', { runType: 'synthetic', browser: testInfo.project.name, ...result });
  console.log(`rVFC vs rAF (SYNTHETIC, headless Chromium): ${JSON.stringify(result)}`);
  expect(result.videoCallbacks).toBeGreaterThan(0);
  expect(result.frames).toBe(180);
});
