# WCAG 2.2 AA quick checklist

## Perceivable
- 1.1.1 Text alternatives for non-text content
- 1.3.1 Info and relationships conveyed by structure (headings, lists, tables, labels)
- 1.4.3 Contrast minimum 4.5:1 (3:1 for large text)
- 1.4.10 Reflow at 320 CSS px without horizontal scroll
- 1.4.11 Non-text contrast 3:1 for UI components and focus indicators

## Operable
- 2.1.1 All functionality available from keyboard
- 2.1.2 No keyboard trap
- 2.4.3 Focus order preserves meaning
- 2.4.7 Focus visible
- 2.4.11 Focus not obscured (minimum)
- 2.5.7 Dragging movements have a single-pointer alternative
- 2.5.8 Target size minimum 24x24 CSS px

## Understandable
- 3.2.2 No unexpected context change on input
- 3.3.1 Errors identified in text
- 3.3.2 Labels or instructions for inputs
- 3.3.8 Accessible authentication (no cognitive test without alternative)

## Robust
- 4.1.2 Name, role, value exposed for all controls
- 4.1.3 Status messages announced without focus change

## Common ARIA patterns
- Dialog: `role="dialog"`, `aria-modal="true"`, labelled by title, focus trapped inside, Escape closes, focus restored.
- Tabs: `tablist`/`tab`/`tabpanel`, arrow keys move between tabs, `aria-selected`.
- Menu button: `aria-haspopup`, `aria-expanded`, arrow-key navigation in the menu.
- Combobox: follow APG combobox pattern exactly; prefer a native `select` or `datalist` if sufficient.
