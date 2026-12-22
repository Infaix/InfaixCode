---
name: unity-development
description: Use when building games in Unity with C#, including MonoBehaviours, ScriptableObjects, prefabs, the new Input System, physics and editor tooling.
---

# Unity Development

## When to use

- Projects with `Assets/` and `ProjectSettings/`, or C# scripts using `UnityEngine`.

## Procedure

1. Check the Unity version (`ProjectSettings/ProjectVersion.txt`) and render pipeline (URP/HDRP/Built-in) before using APIs.
2. Never hand-edit `.meta` files, scenes or prefabs as YAML unless unavoidable; GUIDs link assets. Create assets through scripts or the editor.
3. Architecture: small MonoBehaviours with single responsibilities; data in ScriptableObjects; pure C# classes for logic that can be unit tested without the engine.
4. Serialise private fields with `[SerializeField]` instead of making them public. Validate references in `OnValidate` or `Awake`.
5. Lifecycle: cache components in `Awake`, subscribe in `OnEnable`, unsubscribe in `OnDisable`. Physics in `FixedUpdate`, input reading in `Update`.
6. Avoid per-frame allocations (LINQ, string concatenation, `GetComponent` in `Update`, `FindObjectOfType`). Pool spawned objects.
7. Use the new Input System with action maps if the project has it; Addressables for large asset loading.
8. Assembly definitions keep compile times down and make test assemblies possible.

## Validation

- Project compiles with no errors in the Console (batch mode: `Unity -batchmode -quit -projectPath . -logFile -`).
- Run EditMode and PlayMode tests with the Unity Test Framework (`-runTests -testPlatform EditMode`).
