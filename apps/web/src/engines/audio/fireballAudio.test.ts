import { afterEach, expect, it, vi } from 'vitest';
import { createFireballAudio } from './fireballAudio';

afterEach(() => vi.unstubAllGlobals());

function fixture(missing = false) {
  const node = () => ({
    connect: vi.fn(), disconnect: vi.fn(), stop: vi.fn(), start: vi.fn(),
    onended: null as (() => void) | null,
    gain: { value: 1, setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() },
  });
  const sources: ReturnType<typeof node>[] = [];
  const gains: ReturnType<typeof node>[] = [];
  const ctx = {
    currentTime: 5, state: 'running', destination: {}, onstatechange: null as (() => void) | null,
    resume: vi.fn(async () => {}), close: vi.fn(async () => {}),
    createGain: () => { const gain = node(); gains.push(gain); return gain; },
    createBufferSource: () => { const source = node(); sources.push(source); return source; },
    decodeAudioData: vi.fn(async () => ({})),
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (missing && url.includes('impact')) throw new Error('offline');
    return { ok: true, arrayBuffer: async () => new ArrayBuffer(1) };
  }));
  const audio = createFireballAudio(() => ctx as unknown as AudioContext);
  audio.unlock();
  return { audio, ctx, sources, gains };
}

it('decodes once, routes only to local output and starts both landing cues together', async () => {
  const { audio, ctx, sources, gains } = fixture();
  audio.flight('incoming', true);
  await vi.waitFor(() => expect(ctx.decodeAudioData).toHaveBeenCalledTimes(3));
  audio.unlock();
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(sources).toHaveLength(0);
  audio.land('incoming');
  expect(sources).toHaveLength(2);
  for (const source of sources) expect(source.start).toHaveBeenCalledWith(5);
  expect(gains[0]!.gain.value).toBe(0.35);
  expect(gains[0]!.connect).toHaveBeenCalledWith(ctx.destination);
  audio.dispose();
  expect(ctx.close).toHaveBeenCalledOnce();
});

it('keeps burns through the next throw, replaces per target, and silences all on mute', async () => {
  const { audio, sources, ctx } = fixture();
  await vi.waitFor(() => expect(ctx.decodeAudioData).toHaveBeenCalledTimes(3));
  audio.land('incoming');
  audio.land('outgoing');
  audio.flight('incoming', true);
  expect(sources[0]!.stop).not.toHaveBeenCalled();
  audio.flight('incoming', false);
  expect(sources[4]!.stop).toHaveBeenCalledOnce();
  audio.land('incoming');
  expect(sources[0]!.stop).toHaveBeenCalledOnce();
  expect(sources[2]!.stop).not.toHaveBeenCalled();
  sources[0]!.onended!();
  audio.setEnabled(false);
  for (const source of sources) expect(source.disconnect).toHaveBeenCalled();
  audio.land('incoming');
  audio.setEnabled(true);
  expect(sources).toHaveLength(7);
});

it('skips missing buffers and suspended playback without a deferred start', async () => {
  const { audio, ctx, sources } = fixture(true);
  await vi.waitFor(() => expect(ctx.decodeAudioData).toHaveBeenCalledTimes(2));
  audio.land('incoming');
  expect(sources).toHaveLength(1);
  ctx.state = 'suspended';
  ctx.onstatechange!();
  expect(sources[0]!.stop).toHaveBeenCalled();
  ctx.resume.mockRejectedValue(new Error('blocked'));
  audio.unlock();
  audio.flight('outgoing', true);
  ctx.state = 'running';
  ctx.onstatechange!();
  expect(sources).toHaveLength(1);
  audio.dispose();
});

it('tolerates a blocked context', () => {
  const audio = createFireballAudio(() => { throw new Error('blocked'); });
  audio.unlock();
  audio.land('incoming');
  audio.dispose();
});
