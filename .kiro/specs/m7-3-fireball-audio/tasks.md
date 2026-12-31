# Tasks

Work on staging only. Leave main untouched. Audio can use M7.1 independently of M7.2.

- [ ] 1. Build a Web Audio service with cached buffers and per-target cleanup. Unit test failure, blocked playback, overlap, stop and mute with a fake context.
- [ ] 2. Wire settings, flight and landing events in Home and Playground. Test both directions, interrupted flights, replacement, reconnect and no replay on fallback.
- [ ] 3. Run web tests, typecheck, build and impact e2e. Verify three asset URLs in the build. Leave manual listening pending for laptop speakers, headphones and a two-person call. Verify outgoing track routing separately from acoustic microphone pickup.
