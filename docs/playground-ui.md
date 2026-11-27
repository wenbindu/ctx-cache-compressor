# Playground UI

The chat and context-diff pages use Bootstrap 5.3.9 CSS, bundled locally from `playground/src/vendor/bootstrap/`. They share `shell.ts` for navigation and theme selection, and `styles.css` for application layout. Bootstrap JavaScript is not needed.

The layout follows the conventional admin screens in [Bootstrap 3's dashboard example](https://getbootstrap.com/docs/3.4/examples/dashboard/) and [AdminLTE 2](https://github.com/ColorlibHQ/AdminLTE/tree/v2.4.18). Components follow the current [Bootstrap form](https://getbootstrap.com/docs/5.3/forms/overview/) and [tab](https://getbootstrap.com/docs/5.3/components/navs-tabs/) conventions.

- Keep the page title and actions in one toolbar, records on the left, and the selected record or form on the right.
- Use Bootstrap buttons, form controls, list groups, tabs and alerts. Keep custom CSS for layout and context comparison.
- Show field labels, values, actions, empty states and operation results. Put algorithm explanations and example narratives in the documentation, not above the workspace.
- Show success or failure after an action. Do not fill an idle page with instructions describing its controls.
- Use the same spacing, typography and component styles on both pages. Only the active navigation item and page content should change.
- Keep prompts, messages and tool results intact. They are session data, not interface copy.

`playground/test/ui-smoke.cjs` checks the shared stylesheet, tabs, examples, export, mobile layout and tool-result editing. The vendored Bootstrap license is kept beside its CSS.
