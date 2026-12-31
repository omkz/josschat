type Direction = 'outgoing' | 'incoming';
type Cue = 'throw' | 'impact' | 'burning';
type Voice = { source: AudioBufferSourceNode; gain: GainNode; release: () => void };
const cues: Cue[] = ['throw', 'impact', 'burning'];

function panel() {
  return { flight: new Set<Voice>(), landing: new Set<Voice>() };
}

export function createFireballAudio(createContext = () => new AudioContext()) {
  const panels = { outgoing: panel(), incoming: panel() };
  const buffers = new Map<Cue, AudioBuffer>();
  const fading = new Set<Voice>();
  let context: AudioContext | undefined;
  let master: GainNode | undefined;
  let enabled = true;
  let disposed = false;
  const requests = new AbortController();

  async function load(ctx: AudioContext, cue: Cue) {
    try {
      const response = await fetch(`/audio/fireball/fireball-${cue}.mp3`, { signal: requests.signal });
      if (!response.ok) return;
      const buffer = await ctx.decodeAudioData(await response.arrayBuffer());
      if (!disposed) buffers.set(cue, buffer);
    } catch {
      // Missing or undecodable cues must not interrupt a call.
    }
  }

  function stop(group: Set<Voice>, immediate = false) {
    for (const voice of group) {
      group.delete(voice);
      fading.delete(voice);
      try {
        if (immediate || context?.state !== 'running') {
          voice.source.stop();
          voice.release();
        } else {
          const now = context.currentTime;
          voice.gain.gain.setValueAtTime(1, now);
          voice.gain.gain.linearRampToValueAtTime(0, now + 0.012);
          fading.add(voice);
          voice.source.stop(now + 0.012);
        }
      } catch {
        voice.release();
      }
    }
  }

  function stopAll() {
    stop(fading, true);
    for (const target of Object.values(panels)) {
      stop(target.flight, true);
      stop(target.landing, true);
    }
  }

  function unlock() {
    if (!enabled || disposed) return;
    try {
      if (!context) {
        const ctx = createContext();
        context = ctx;
        master = ctx.createGain();
        master.gain.value = 0.35;
        master.connect(ctx.destination);
        ctx.onstatechange = () => {
          if (ctx.state !== 'running') stopAll();
        };
        for (const cue of cues) void load(ctx, cue);
      }
      if (context.state !== 'running') void context.resume().catch(() => {});
    } catch {
      // Browser policy or missing Web Audio. Never queue a cue for a future unlock.
    }
  }

  function play(group: Set<Voice>, cue: Cue, when: number) {
    const buffer = buffers.get(cue);
    if (!buffer || !enabled || !master || context?.state !== 'running') return;
    let source: AudioBufferSourceNode | undefined;
    let gain: GainNode | undefined;
    function release() {
      if (source) source.onended = null;
      source?.disconnect();
      gain?.disconnect();
      group.delete(voice);
      fading.delete(voice);
    }
    let voice: Voice;
    try {
      source = context.createBufferSource();
      gain = context.createGain();
      voice = { source, gain, release };
      source.buffer = buffer;
      source.connect(gain);
      gain.connect(master);
      group.add(voice);
      source.onended = release;
      source.start(when);
    } catch {
      release();
    }
  }

  return {
    unlock,
    stopAll,
    setEnabled(value: boolean) {
      enabled = value;
      if (!enabled) stopAll();
    },
    flight(direction: Direction, active: boolean) {
      const group = panels[direction].flight;
      stop(group);
      if (active && context) play(group, 'throw', context.currentTime);
    },
    land(direction: Direction) {
      const group = panels[direction].landing;
      stop(group);
      if (!context) return;
      const when = context.currentTime;
      play(group, 'impact', when);
      play(group, 'burning', when);
    },
    dispose() {
      disposed = true;
      requests.abort();
      stopAll();
      buffers.clear();
      master?.disconnect();
      if (context) {
        context.onstatechange = null;
        void context.close().catch(() => {});
      }
    },
  };
}
