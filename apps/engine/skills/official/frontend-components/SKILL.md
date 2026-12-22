---
name: frontend-components
description: Use when building or modifying frontend UI components and pages in React, Vue, Svelte or similar frameworks, including state, styling, forms and responsive layout.
---

# Frontend Components

## When to use

- New components, pages, forms or layout work in a web frontend.

## Procedure

1. Identify the framework, styling approach (CSS modules, Tailwind, CSS-in-JS), component library and state management already used. Reuse existing components before writing new ones.
2. Define the component API first: props or inputs, events or callbacks, slots or children. Keep components presentational where possible; lift data fetching and side effects to containers, hooks or loaders.
3. State: keep it local unless shared; derive values instead of duplicating state; never store what can be computed.
4. Render every state explicitly: loading, empty, error, success, and disabled/pending for actions.
5. Forms: label every input, validate on submit and on blur, show errors next to fields, prevent double submission.
6. Layout: mobile-first, use the project's spacing and breakpoint tokens, avoid fixed pixel heights for text containers.
7. Accessibility basics as you build: semantic elements (`button`, `nav`, `label`), visible focus, alt text. Run `accessibility-audit` for anything user-facing and complex.
8. Performance: avoid re-render storms (stable callbacks and keys), lazy-load heavy routes, size images.

## Validation

- Component tests cover rendering of each state and the main interaction.
- Type check and lint pass.
- Visually check at narrow and wide viewports.
