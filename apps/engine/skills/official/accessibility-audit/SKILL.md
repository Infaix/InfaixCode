---
name: accessibility-audit
description: Use when auditing or fixing accessibility (a11y) of a web UI against WCAG 2.2, covering semantics, keyboard navigation, screen readers, ARIA, focus and colour contrast.
---

# Accessibility Audit

## When to use

- Reviewing user-facing UI for accessibility, or fixing reported a11y issues.

## Procedure

1. Run an automated pass first (axe-core via Playwright or the browser extension, Lighthouse a11y). Automated tools catch roughly a third of issues; treat results as a starting list.
2. Keyboard pass: Tab through every interactive element. Check visible focus, logical order, no traps, Escape closes overlays, focus returns to the trigger.
3. Semantics: native elements over ARIA (`button` not `div onclick`), one `h1`, heading levels in order, landmarks, labelled form controls, `alt` on informative images and empty `alt` on decorative ones.
4. ARIA only where native semantics cannot express the pattern; follow the WAI-ARIA Authoring Practices pattern exactly (load the `wcag-checklist` reference for common patterns).
5. Screen reader spot check (NVDA, VoiceOver) on the main flow: names, roles, states and live-region announcements make sense.
6. Visual: text contrast 4.5:1 (3:1 large text and UI components), no information by colour alone, usable at 200% zoom and 320px width, respects `prefers-reduced-motion`.
7. Report each issue with WCAG criterion, severity, location and fix. Fix blockers first: keyboard traps, unlabeled controls, missing focus.

## Validation

- Automated scan shows no critical or serious violations on audited pages.
- Main user flow is completable with keyboard only.
