# Design

How the Taskies apps are laid out: spacing, shape, icons, motion, the component kit, and voice. The logo, colours and type are in the [brand kit](./brand/README.md).

## Layout

**Wide screens** have three columns: the sidebar, the page, and the task panel, which docks beside the list and leaves it usable. The sidebar holds, from the top, Search and the add button, the views (Inbox, Today, Upcoming, Filters and Labels), favourites, projects (per account when there are several), and at its foot the running timer and the account with its sync status, whose menu leads to Time and Settings. Search and Ask AI share one dialog (`Ctrl+K`, `Ctrl+J`).

**Phones** have a header, the page, and a bar of tabs at the bottom (Today, Upcoming, Search, Browse) with the add button above it. A task opens as a sheet, menus rise from the bottom edge, and Browse holds what the sidebar shows elsewhere.

| Page | What it shows |
| --- | --- |
| Today, the home page | Overdue, today and the days ahead, with the timer, habits and sync status beside them. Settings, Home sets which sections show and in what order, per device |
| Upcoming | The same tasks as a list, week, month or year |
| Project, label, filter, Inbox | A list or a board, chosen per page |

A list page has a title row (its view switch, sorting, and the add button) and under it the filter bar, which narrows the page by project, label, priority and completion.

## Spacing and Shape

- Spacing follows the 4 px grid of Tailwind: 4, 8, 12, 16, 24, 32, 48. Rows use 8 to 12 px vertical padding, sections 24 px apart.
- Rows come in two densities, Comfortable and Compact (Settings, General), kept per device.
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
| Segments | `.segments`, `.segment` | One choice out of a few that all stay visible (List and Board, Light and Dark) |
| Tabs | `.tab-list`, `.tab` | Accent line under the open tab |
| Quiet button | `.outline-button` | 1 px `--line` border, for actions beside a value ("Add", "Reschedule") |
| Primary button | `.primary-button` | Accent fill, 600 weight |
| Secondary button | `.secondary-button` | `--hover` fill |
| Danger button | `.danger-button` | Overdue red text, no fill |
| Text field | `.text-field` | 1 px `--line` border, 6 px radius |
| Dialog | `.sheet` | 12 px radius; a bottom sheet with 24 px top corners on phones |
| Toast | `.toast` | Inverted colours, bottom of the screen, with Undo |

## Voice

Short, plain, friendly. Say what happened and what to do next ("Task completed. Undo"), not how the system feels about it. No exclamation marks, no jargon.

- **Title Case** for names: page and section headings, settings rows, buttons, menu items, field labels, group headings and fixed values ("Accounts and Sync", "Start Timer", "User Name", "No Date", "This Week"). Articles, short conjunctions and short prepositions stay lower case inside a name ("Backup and Restore", "End-to-End Encryption").
- **Sentence case** for everything that is a sentence: summaries under a row, messages, and questions in dialogs ("Restore this backup?").
- **One short label each.** A list under a verb heading does not repeat the verb: under "Add" the rows are "Taskies Server", "CalDAV", "EteSync".
- **No help paragraphs in screens.** At most one short line where it prevents a mistake or tells where data goes; the details live in `docs/` behind a "Learn More" link.

## Settings

Settings has one page per subject. Wide screens show the list of pages beside the open one, phones show the list first.

| Page | What it holds |
| --- | --- |
| General | What shapes the app every day: theme, density and accent, reminders, time tracking, search history |
| Home | Which sections Home shows, and in what order |
| Accounts and Sync, Backup and Restore | Where data lives |
| Task Defaults | What new tasks start with |
| Connected Apps | Links with Habits and Milestones, when signed in to a Taskies server |
| AI Helper | Only when a server offers it |
| About | Version, license, links |

A form inside a page (adding an account) is its own step in history, so Back returns to the page, not to the list.
