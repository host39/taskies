# Design

How the Taskies apps are laid out: spacing, shape, icons, motion, the component kit, and voice. The logo, colours and type are in the [brand kit](./brand/README.md).

## Spacing and Shape

- Spacing follows the 4 px grid of Tailwind: 4, 8, 12, 16, 24, 32, 48. Rows use 8 to 12 px vertical padding, sections 24 px apart.
- Touch targets are at least 44 px on touch screens (the checkbox keeps a 44 px target around its 22 px box).

| Radius | Size | Use |
| --- | --- | --- |
| `rounded-sm` / `rounded` | 2 to 4 px | Keyboard keys, tiny badges |
| `rounded-md` | 6 px | Buttons, fields, icon buttons |
| `rounded-lg` | 8 px | Task rows, toasts, menus |
| `rounded-xl` | 12 px | Dialogs, cards |
| `rounded-3xl` | 24 px | Phone bottom sheets (top corners) |
| `rounded-full` | Pill | Chips, the FAB, avatars |

Elevation is quiet: borders first, then `shadow-lg` for toasts and menus and `shadow-xl` for dialogs. No coloured shadows.

## Icons and Motion

- Icons come from Lucide (`react-icons/lu`): 2 px strokes, rounded ends, which match the mark. 18 px in navigation and rows, 16 px inline, 20 to 24 px on phones.
- Colour icons only when it means something (Inbox blue, Today green, priority flags); otherwise use `--muted`.
- Motion is short and soft: 150 to 300 ms, `ease-out`. Things rise into view, checkboxes fill when ticked. Everything respects `prefers-reduced-motion`.

## Components

The shared classes in `main.css` are the component kit; reuse them before adding new styles.

| Component | Class | Notes |
| --- | --- | --- |
| Task checkbox | `.task-check` | Rounded square like the logo's bullet, 18 px with a 5 px radius (22 px and 7 px on touch); border tinted by priority, fills with the accent when ticked. The same shape on the Android widgets |
| Task row | `.task-row` | 8 px radius, hover tint on pointer devices only |
| Chip | `.task-chip` | Pill, 12 px text, for dates, labels, projects |
| Primary button | `.primary-button` | Accent fill, 600 weight |
| Secondary button | `.secondary-button` | `--hover` fill |
| Danger button | `.danger-button` | Overdue red text, no fill |
| Text field | `.text-field` | 1 px `--line` border, 6 px radius |
| Dialog | `.sheet` | 12 px radius; a bottom sheet with 24 px top corners on phones |
| Toast | `.toast` | Inverted colours, bottom of the screen, with Undo |

## Voice

Short, plain, friendly. Say what happened and what to do next ("Task completed. Undo"), not how the system feels about it. No exclamation marks, no jargon.

- **Title Case** for names: page and section headings, settings rows, buttons, menu items, and field labels ("Accounts and Sync", "Start Timer", "User Name"). Articles, short conjunctions and short prepositions stay lower case inside a name ("Backup and Restore", "End-to-End Encryption").
- **Sentence case** for everything that is a sentence or a value: summaries under a row, statuses, messages, questions in dialogs, and field values ("No date", "Restore this backup?").
- **One short label each.** A list under a verb heading does not repeat the verb: under "Add" the rows are "Taskies Server", "CalDAV", "EteSync".
- **No help paragraphs in screens.** At most one short line where it prevents a mistake or tells where data goes; the details live in `docs/` behind a "Learn More" link.

## Settings

The Settings list has one page per subject. **General** holds what shapes the app every day: the theme and colour, reminders (ring time, notifications, alarms), time tracking, and search history. Then Accounts and Sync with Backup and Restore (where data lives), Task Defaults, the AI Helper when a provider is configured, Device Configuration, and About. A form inside a page (adding an account) is its own step in history, so Back returns to the page, not to the list.
