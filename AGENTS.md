# Agent Instructions

Before starting a substantial task, check the current [DotMCP development working agreement](https://github.com/atb00ker/dotmcp/blob/main/development/CLAUDE.md) and its linked rules and skills on the default branch. Follow the guidance relevant to the task alongside the user’s latest instructions and this repository’s instructions. If DotMCP is unavailable, use the owner’s reviewed brief and local guidance, and report the access limitation.

## Test layout

Put tests, test-only helpers, fixtures, and test-server setup under the relevant package's `tests/` directory. Keep production entry points independent of test code. Prefer testing through the normal entry point. In Rust, private unit tests can stay private using a test-only module declaration that points to `tests/`. Keep production APIs and visibility driven by runtime callers.

## Interface copy

Use Title Case for application page and dialog titles, field and navigation labels, and actions. Use sentence case for explanatory prose and error details.

## Dependency Updates

Before `1.0.0`, merge dependency updates without a release wait once their checks pass ([dependency updates](docs/dependency-updates.md)). For a verified Critical CVE affecting Taskies, record the advisory and the verification. Follow the [DotMCP dependency review skill](https://github.com/atb00ker/dotmcp/blob/main/development/skills/dependency-updates/SKILL.md).
