# Design

Use one lazily unlocked AudioContext with a master GainNode connected only to its local destination. Start at gain 0.35, tune by ear on laptop speakers. Keep stereo headroom for simultaneous hits. Resume on user interaction. Preload and decode these local MP3s once when enabled.

| Asset under /audio/fireball/ | Trigger | Length |
| --- | --- | --- |
| fireball-throw.mp3 | Accepted flight start | 1.2 s |
| fireball-impact.mp3 | Landing | 1.4 s |
| fireball-burning.mp3 | Same landing | 2.5 s |

Use the existing flight IDs and consumed landing keys in HomeView and Playground. Scope by session, direction and flight. Trigger independently of shader, DOM remounts and reduced-motion timers. Use the actual landing signal, never a second 1.2 s timer. Schedule both landing sources at one context time. Skip unavailable buffers. Never queue playback until decoding or resume.

Track sources separately for flight and landing per target. A subsequent flight can overlap the previous burn until its own landing. Stop on cancellation or replacement with a short gain ramp to avoid clicks. Disconnect ended nodes and ignore stale callbacks. Keep audio failure isolated.
