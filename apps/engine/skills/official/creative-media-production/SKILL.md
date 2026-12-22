---
name: creative-media-production
description: Use when producing creative media with code, such as programmatic video (Remotion, FFmpeg), motion graphics and animation, sprite sheets, or audio processing pipelines.
---

# Creative Media Production

## When to use

- Generating or editing video, animation, sprites or audio programmatically.

## Procedure

1. Pin down the deliverable spec before building: resolution, frame rate, duration, aspect ratio, codec and container, colour space, audio sample rate, target platform limits.
2. Choose the tool for the job: Remotion or Motion Canvas for code-driven video; FFmpeg for transcoding, trimming, concatenation and filters; Blender or After Effects scripting for 3D and compositing; sprite packers (TexturePacker, free-tex-packer) for sprite sheets; SoX or FFmpeg for audio.
3. Keep source assets separate from generated output; make renders reproducible from scripts and config.
4. Timing: define a timeline in frames (not milliseconds) for video; ease animations with consistent curves; respect reduced-motion requirements for UI animation.
5. Sprite sheets: power-of-two atlases where the engine prefers it, padding to avoid bleeding, a JSON or engine-native metadata file.
6. Render a short low-resolution preview before the full render. Check audio sync and loudness (around -14 LUFS for streaming platforms).
7. Encode final output with settings matching the platform's recommendations.

## Validation

- `ffprobe` confirms resolution, frame rate, duration and codecs match the spec.
- Visual check of the first, middle and last seconds of the render.
