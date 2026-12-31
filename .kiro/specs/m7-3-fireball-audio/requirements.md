# M7.3 Fireball Audio

1. In Playground and a connected Match each browser plays one local throw cue per accepted flight. Only a completed landing starts impact and burning together. Both directions and gesture or button releases use the same rules.
2. A Sound effects toggle in Home Settings and Playground controls only these cues. Default on at a conservative volume after browser audio unlock. Keep the setting for the page session. Off immediately silences all effects.
3. Preserve call volume and microphone controls. Never mix cues into outgoing media. No network events, backend changes, dependency or user recordings.
4. Cancel pending cues on flight cancellation. Stop active sounds on pause, camera stop, Next, Match end, navigation or disposal. Same-panel replacements stop old landing sounds. Two panels may play independently.
5. Missing assets, blocked audio or a suspended context must never delay visuals or start stale sounds. Reconnect, UI updates, CSS fallback and unmuting never replay cues.
