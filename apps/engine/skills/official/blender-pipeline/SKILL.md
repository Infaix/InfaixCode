---
name: blender-pipeline
description: Use when automating Blender with Python (bpy), building 3D asset pipelines, or exporting models to game engines via glTF/FBX with correct scale, materials and naming.
---

# Blender Pipeline

## When to use

- Writing `bpy` scripts or add-ons, batch processing `.blend` files, or preparing assets for Godot, Unity, Unreal or the web.

## Procedure

1. Confirm the Blender version; `bpy` APIs change between major versions. Run scripts headless: `blender -b file.blend --python script.py -- <args>`.
2. In scripts, prefer data API (`bpy.data`, direct object and mesh access) over operators (`bpy.ops`), which depend on UI context and selection state.
3. Asset conventions before export: apply scale and rotation, origin at a meaningful pivot, metres as unit, consistent naming (`SM_`, `SK_`, `MAT_` or the project's scheme), no unused data blocks (`bpy.ops.outliner.orphans_purge`).
4. Export per target:
   - Godot and web: glTF 2.0 (`.glb`), Principled BSDF materials, +Y up handled by the exporter.
   - Unity: FBX with "Apply Transform", or glTF via a package; check forward axis.
   - Unreal: FBX, smoothing groups exported, scale 1.0 with metre units.
5. Keep polygon budgets and texture sizes per target platform; generate LODs if the engine expects them.
6. For batch jobs, write logs and a manifest (file, objects, triangle counts, warnings) instead of printing only.

## Validation

- Re-import the exported file into the target engine (or a glTF validator for `.glb`) and check scale, orientation and materials.
- Script exits with non-zero status on any failed file.
