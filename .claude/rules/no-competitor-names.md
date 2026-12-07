# No Competitor Names

The owner's standing rule: Taskies is a self-hosted todo list application, described on its own terms. Never name other task, todo, or productivity apps, and never describe Taskies as "like", "inspired by", "in the spirit of", or "an alternative to" one.

## Where It Applies

Everywhere a person can read it: the README, docs, the changelog and release notes, app UI text, store listings, code comments, test names, commit messages, issues, and pull requests.

## Instead

- Describe the behaviour itself: "completing a recurring task moves it to its next date", not "as in another app".
- Cite standards, not products: RFC 5545 for recurrence, CalDAV and iCalendar for sync.
- Feature comparisons with other apps do not go in the repository.

## Allowed

- Wire-format data that a real client writes, kept for interoperability: CalDAV test fixtures, `PRODID` lines, and vendor property names such as `X-APPLE-SORT-ORDER`.
- Naming servers or services a person connects to, such as a CalDAV server or an OpenID Connect provider, where the setting needs it.
