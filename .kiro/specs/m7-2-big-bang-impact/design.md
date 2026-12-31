# Design

Reuse FireballImpact and the shared 256 × 192 impactFire hub. Derive each phase from elapsed milliseconds since landing. Keep the existing flame envelope independent. Extend impactFireBackend's aspect-correct shader with a turbulent rim, an expanding ring and seeded radial sparks. Square signed radial distances by multiplication. Skip expired phases. Use a transparent ring over the video without sampling the video.

Apply a small damped translation to a clipped media wrapper only. Preserve mirroring. Skip shake where cropping cannot hide edges. Key the animation to the existing impact. Remove it on replacement, cancellation or disposal. Keep CSS fallback on the original timeline and never restart the burst. Sound is M7.3.
