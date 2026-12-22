---
name: unreal-development
description: Use when developing with Unreal Engine 5 in C++ or Blueprints, including actors and components, the gameplay framework, UPROPERTY/UFUNCTION reflection and build configuration.
---

# Unreal Development

## When to use

- Projects with a `.uproject`, `Source/` C++ modules or Blueprint-heavy gameplay.

## Procedure

1. Check the engine version in the `.uproject` and the module layout in `Source/<Module>/<Module>.Build.cs`. Add module dependencies there, not by include hacks.
2. Use the gameplay framework as intended: GameMode (rules, server only), GameState (replicated match state), PlayerController (input and UI ownership), PlayerState, Pawn/Character (body).
3. Split logic between C++ and Blueprints deliberately: systems, performance-critical and reusable code in C++; tuning and content wiring in Blueprints via `BlueprintCallable`, `BlueprintImplementableEvent` and exposed `UPROPERTY`s.
4. Reflection: every UObject pointer that must survive GC is a `UPROPERTY()` (or `TObjectPtr` in UE5). Use `TWeakObjectPtr` for non-owning references.
5. Prefer components for reusable behaviour. Use Enhanced Input for input mapping, Gameplay Ability System only if the project already uses it or needs it.
6. Multiplayer: server authoritative; mark replicated properties with `Replicated`/`ReplicatedUsing` and register in `GetLifetimeReplicatedProps`; validate RPCs.
7. Avoid Tick where timers or events suffice; disable tick on actors that do not need it.

## Validation

- Project builds for the editor target (`Build.bat <Project>Editor Win64 Development <path>.uproject`).
- Automation tests (if present) run via `-ExecCmds="Automation RunTests <filter>"`.
