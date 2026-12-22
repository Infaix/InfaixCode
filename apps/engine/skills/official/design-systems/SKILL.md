---
name: design-systems
description: Use when creating or extending a design system, including design tokens, theming, a shared component library and usage guidelines.
---

# Design Systems

## When to use

- Establishing tokens or themes, consolidating duplicated components, or adding a component to a shared library.

## Procedure

1. Inventory what exists: colours, type scale, spacing, radii, shadows and components actually used in the codebase. Count duplicates and near-duplicates.
2. Define tokens in layers: primitive tokens (raw values), semantic tokens (`color.text.muted`, `space.inset.md`), component tokens only where needed. Components consume semantic tokens only.
3. Theming: express light/dark and brand themes by swapping semantic token values, not by branching inside components.
4. Components: one source of truth per pattern. Define variants and sizes as a closed set; expose composition (slots/children) instead of boolean-prop explosions.
5. Accessibility is part of the component contract: focus states, contrast for every token pair used together, keyboard behaviour.
6. Document each component with purpose, do/don't, props table and examples. Generate from code where possible.
7. Migrate call sites incrementally; add a lint rule or codemod to stop new uses of deprecated styles.

## Validation

- Token pairs used for text meet WCAG AA contrast.
- Visual regression or story snapshots cover every variant.
