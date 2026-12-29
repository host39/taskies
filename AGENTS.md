# Agent Instructions

Before starting a substantial task, read the [development working agreement](.claude/DEVELOPMENT.md) and follow the guidance relevant to the task.

## Test layout

Put tests, test-only helpers, fixtures, and test-server setup under the relevant package's `tests/` directory. Keep production entry points independent of test code. Prefer testing through the normal entry point. In Rust, private unit tests can stay private using a test-only module declaration that points to `tests/`. Keep production APIs and visibility driven by runtime callers.

## Interface copy

Use Title Case for application page and dialog titles, field and navigation labels, and actions. Use sentence case for explanatory prose and error details.

## Dependency Updates

Before `1.0.0`, merge dependency updates without a release wait once their checks pass ([dependency updates](docs/dependency-updates.md)). For a verified Critical CVE affecting Taskies, record the advisory and the verification. Follow the [dependency review skill](.claude/skills/dependency-updates/SKILL.md).
