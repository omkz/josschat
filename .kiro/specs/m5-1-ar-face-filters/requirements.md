# Requirements Document

## Introduction

M5.1 adds modular face filters for desktop browsers, starting with 3D black sunglasses. Filters draw into the existing Composite_Canvas, so partners see them through the current WebRTC video. No backend, database or dependency changes.

**Current state:** one FaceLandmarker (one face, transformation matrices off) loads lazily and runs only when an effect needs it. In Gesture_Mode, face inference runs only while Ghost is transformed. Home has no effect picker; the Playground has one.

**Decisions (approved):**
1. **Head pose:** derived from the existing smoothed face landmarks. The FaceLandmarker options stay unchanged.
2. **Ghost:** the sunglasses hide while Ghost is transformed.
3. **Gesture tracking off:** an active filter still runs face tracking, never hand tracking.
4. **Picker:** a "Face filter" group in Home Settings, and next to the Playground effect picker. The selection lasts for the page session and defaults to Off.
5. **Guests:** filters work in the local preview.

## Glossary

- **Face_Filter**: a typed definition with a unique `id`, a label and its own visual.
- **Filter_Picker**: a control listing Off and every Face_Filter.
- **Active_Filter**: the selected Face_Filter, or Off.
- **Head_Pose**: face position, rotation and scale from the landmarks.
- Other terms: as in M1–M4.

## Requirements

### Requirement 1: Filter registry

1. Face_Filters SHALL be defined in one registry keyed by unique ids. Sunglasses is the first entry.
2. Adding a Face_Filter SHALL need only a new definition and its visual.

### Requirement 2: Sunglasses

1. WHILE Sunglasses is active and a face is tracked, THE Render_Engine SHALL draw 3D black sunglasses aligned to the eyes, following Head_Pose position, roll, yaw, pitch and scale.
2. Alignment SHALL hold at every Quality_Tier and in the mirrored preview. The transmitted video stays unmirrored.
3. With Reduced_Motion, the sunglasses SHALL appear and disappear without animation.

### Requirement 3: Picker

1. THE Filter_Picker SHALL offer Off and every Face_Filter, with accessible labels and keyboard use.
2. A selection SHALL apply without restarting the camera or the Match.

### Requirement 4: Tracking use

1. Filters SHALL reuse the existing FaceLandmarker and SHALL NOT create another face inference instance.
2. WHILE the Active_Filter is Off, face tracking SHALL load and run only when another effect needs it.
3. WHILE the face model loads, THE Web_App SHALL show a loading state and draw no filter.

### Requirement 5: Face loss

1. WHEN the face is lost, the sunglasses SHALL hide within the existing loss grace. On reacquisition they SHALL appear at the new position without sliding from the old one.
2. A face-model load failure SHALL show an error with retry and SHALL NOT affect the camera, the Match or other effects.

### Requirement 6: Preservation

1. Ghost, Fireball, Shield and gesture behavior and their tests SHALL stay unchanged.
2. M4.3 scheduling and diagnostics SHALL apply to filters. Filter GPU resources SHALL be released on filter change, camera stop and dispose.
3. Partners SHALL see filters only through the existing Outgoing_Video_Track, with no new network messages.

### Requirement 7: Occlusion

1. Parts of the sunglasses behind the face or head SHALL be hidden, so the far temple arm disappears behind the head when it turns and the near arm stays visible.
2. Occlusion SHALL use the tracked face shape and SHALL NOT draw anything visible itself.

### Requirement 8: Switching during a Match

1. WHILE a Match is connected, switching filters (including Off) SHALL NOT stop, replace or renegotiate the Outgoing_Video_Track, and the partner's video SHALL keep receiving frames.
2. A face-model load triggered by a switch SHALL NOT block rendering.
