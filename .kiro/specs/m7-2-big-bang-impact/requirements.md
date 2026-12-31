# M7.2 Big Bang Impact

Upgrade the M7.1 Fireball landing in Home and Playground with a cinematic supernova effect. Prioritize desktop Chrome.

## 1. Landing and timing

Each completed flight triggers one explosion at its endpoint, clipped to the target panel. Outgoing flights target the remote panel and incoming flights target the local panel. Cancelled flights trigger nothing.

Time each phase independently from landing. Phases may overlap.

- A bright, compact energy core peaks within 100 ms.
- Turbulent orange and deep red plasma expands outward and dissipates by 400 ms.
- A translucent circular shockwave expands and fades by 600 ms. It stays round on wide and narrow panels.
- Radial sparks and debris travel outward and fade completely by 800 ms.

Preserve M7.1’s bottom flames, rising embers and fade. The full impact ends 2.5 seconds after landing.

## 2. Visibility and motion

Keep the target’s face visible throughout. Avoid full-panel white flashes and repetitive flashing.

Shake only the target video once at landing, with at most 3 CSS pixels of displacement for up to 150 ms. Expose no edges. Controls, chat, panel boundaries and the other video stay still.

With reduced motion, show only M7.1’s static glow fading within one second. Disable shake.

## 3. Continuity and scope

Preserve independent simultaneous impacts and same-panel replacement. CSS fallback must preserve elapsed time without replaying the explosion or shake. Clear effects, transforms and timers on pause, camera stop, Next, Match end or disposal.

Reuse the existing procedural GLSL shader and shared renderer. Keep effects local and outside outgoing media. Add no canvases, models, dependencies, network messages, backend changes or gameplay changes. Defer video distortion and reserve sound for M7.3.
