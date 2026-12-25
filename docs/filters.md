# Filters

Taskies filters pick tasks with a short query. The engine lives in `taskies-domain` (`packages/domain/src/filter/`) and reaches the web app through `@taskies/wasm`, so every app (and the MCP tools in `taskies-tools`) reads a query the same way. Filters and search run on the device only: the server never filters or searches ([sync.md](./sync.md#the-client-holds-the-data)).

Keywords are case-insensitive, and extra spaces between words do not matter.

## Two Rules for Every Query

- **Completed tasks.** A query that never names `completed` (anywhere, even under `!`) leaves completed tasks out. `today` means the open tasks due today; `today & completed` finds the finished ones, and `today & (open | completed)` both.
- **Time zone.** Due dates are floating local dates, as in CalDAV. Creation and change times are stored as UTC milliseconds; the caller passes the user's offset from UTC in minutes, which maps a timestamp to the user's local date for `created before:` and the like.

## Dates

| Query | Matches tasks due |
| --- | --- |
| `today`, `tomorrow`, `yesterday` | On that day |
| `overdue` | Open and due before today, or today at a time before now |
| `no date`, `has date` | Without, or with, a due date |
| `next 7 days`, `7 days` | Today through 7 days ahead (`next 0 days` is today) |
| `this week`, `next week` | Monday through Sunday of this week, or the next one |
| `this month` | In the current calendar month |
| `due: <date>` | On the date |
| `due before: <date>` | Before the date, not on it |
| `due after: <date>` | After the date, not on it |

A `<date>` is `YYYY-MM-DD`, `today`, `tomorrow`, `yesterday`, `+N days` or `-N days` (`day` works too). Day counts go up to 10000.

| Query | Matches tasks |
| --- | --- |
| `created before: <date>`, `created after: <date>` | Created on a local date before, or after, the date |
| `modified before: <date>`, `modified after: <date>` | Last changed on a local date before, or after, the date |

## Tasks

| Query | Matches tasks |
| --- | --- |
| `p1`, `p2`, `p3`, `p4` | With that priority (`p1` is the highest) |
| `no priority` | With priority 4 (printed as `p4`) |
| `#Work` | In the project named Work, not its sub-projects |
| `##Work` | In Work or any project inside it |
| `#Inbox` | In the Inbox |
| `/Next` | In a section named Next, in any project |
| `#Work & /Next` | In the Next section of Work |
| `@home` | With the label home |
| `no labels`, `has labels` | Without labels, or with at least one |
| `subtask` | With a parent task |
| `parent` | With subtasks |
| `has notes` | Whose notes are not blank |
| `completed`, `open` | Completed, or not |
| `search: milk eggs` | Whose title, notes or label names contain every word |
| `all` | Every task (open ones, under the completed rule) |
| `recurring` | Tasks that repeat ([recurrence.md](./recurrence.md)) |

A project, section or label name runs until an operator, a parenthesis or a comma, so `#Work stuff & p1` means the project "Work stuff". Names match in any case. Put `\` before `&`, `|`, `(`, `)`, `,` or `\` to use it in a name: `#R\&D`.

`search:` ignores case and the accents of the Latin alphabets: `search: creme` finds "Crème brûlée", and `strasse` finds "Straße".

A name that matches no project, section or label is not an error, since it may be created later; the query then matches nothing for that name, and `checkFilter` lists the name so the UI can warn.

## Time

Time tracking (issue #17, `packages/domain/src/time`) adds these. Time spent counts subtasks into their parents, and running timers up to now.

| Query | Matches tasks |
| --- | --- |
| `spent over: 1h` | With more than an hour spent |
| `spent under: 30m` | With less than 30 minutes spent (none counts) |
| `estimate over: 2h`, `estimate under: 15m` | With an estimate above, or below, the duration |
| `has estimate`, `no estimate` | With, or without, a time estimate |
| `over estimate` | Whose time spent is more than their estimate |

A duration is `45m`, `2h`, `1h 30m`, `1:30` or `90` (minutes); it prints as `45m`, `2h` or `1h 30m`. The visual builder does not offer these yet: a query that uses them is edited as text. To count time, pass `timeEntries` with the data and `instant` (milliseconds) with the options; without them every task has spent nothing.

## Operators

| Operator | Meaning |
| --- | --- |
| `a & b` | Both |
| `a \| b` | Either |
| `!a` | Not |
| `( )` | Grouping |
| `a, b` | Two separate queries, shown as two lists |

`!` binds tightest, then `&`, then `|`: `p1 | p2 & @home` means `p1 | (p2 & @home)`.

## Examples

| Query | Shows |
| --- | --- |
| `today \| overdue` | What to do today, like the Today view |
| `(today \| overdue) & #Work` | Today's work |
| `next 7 days & !#Inbox` | The coming week, without unsorted tasks |
| `##Work & p1, ##Work & p2` | Urgent and important work, as two lists |
| `@errand & !subtask` | Errands, top-level tasks only |
| `no date & !completed & created before: -30 days` | Undated tasks older than a month |
| `search: invoice \| @finance` | Anything about invoices |
| `completed & modified after: -7 days` | What was finished this week, roughly |

## Errors

A query can contain up to 2,000 Unicode characters and 32 nested groups or negations along any branch.

A query that does not parse fails with a message and the span to underline, for example `due before:` gives "Expected a date after due before:". In Rust the span counts characters; `parseFilter` in `@taskies/wasm` converts it to JavaScript string indexes and throws a `FilterSyntaxError` with `message`, `start` and `end`.

## The Filter Tree

`parse` returns one `Filter` per query. It is plain JSON tagged by `kind`, so a visual builder can create and edit it, and `print` gives the canonical text back (`parse(print(filters))` returns the same tree):

```json
{
  "kind": "and",
  "filters": [
    { "kind": "project", "name": "Work", "subprojects": true },
    { "kind": "not", "filter": { "kind": "dueBefore", "date": { "kind": "relative", "days": 0 } } },
    { "kind": "priority", "level": 1 }
  ]
}
```

That tree prints as `##Work & !due before: today & p1`. Dates are `{ "kind": "date", "date": "2026-12-24" }` or `{ "kind": "relative", "days": -3 }`.

## Sorting and Grouping

`runFilter` selects, sorts and groups in one call and returns one list of groups per query.

| Sort key | Order when ascending |
| --- | --- |
| `due` | Earlier first; timed tasks before all-day ones on the same day; undated tasks always last |
| `priority` | `p1` first |
| `title` | Alphabetical, ignoring case and accents |
| `created`, `modified` | Oldest first |
| `project` | Sidebar order |
| `spent` | Least time spent first (subtasks included) |
| `estimate` | Smallest estimate first; tasks without one always last |
| `order` | Manual (drag) order |

Several sort keys apply in turn; remaining ties fall back to manual order, then id.

| Grouping | Groups, in order |
| --- | --- |
| `none` | `all` |
| `due` | `overdue`, `earlier` (completed tasks due before today), `today`, `tomorrow`, `next-7-days` (2 to 7 days ahead), `later`, `no-date` |
| `priority` | `p1` to `p4` |
| `project` | Project ids in sidebar order |
| `label` | Label ids in label order, then `none`; a task with several labels is in each of their groups |
| `section` | `none` first, then section ids by project and order |

Every group has a stable `key`, a display `title` and its task `ids` in sorted order. Empty groups are left out.

## Using It From the Web App

```ts
import { parseFilter, runFilter } from "@taskies/wasm";

const filters = parseFilter("(today | overdue) & #Work, @errand");
const lists = runFilter(filters, { projects, sections, labels, tasks }, {
  today: "2026-12-04",
  now: "09:30:00",
  offsetMinutes: 60,
  sort: [{ key: "due" }, { key: "priority" }],
  group: "due",
});
```

`checkFilter(filters, data)` lists names that match nothing, and `searchTasks(query, data, options)` runs the search box with the same matching as `search:` (open tasks only; add `& (open | completed)` to a `search:` filter to include finished ones). With 10,000 tasks a run takes about 10 ms natively in a release build.
