---
name: document-features
description: Create, backfill, verify or update docs/FEATURE.md for a new or existing project. Capture all supported and approved behavior in enough detail to rebuild it from the idea, architecture and feature specification alone.
---

# Document Features

The owner can start an existing repository with this request.

```text
Follow .claude/skills/document-features/SKILL.md for <REPOSITORY_URL>. Create or refresh docs/FEATURE.md from the actual product and approved requirements. Verify coverage and open a documentation-only pull request. Report gaps and open decisions. Do not implement features or create issues.
```

Follow the [working agreement](../../DEVELOPMENT.md) and the target's instructions. Use the [feature template](FEATURE.md). When another skill calls this one, follow its delivery instructions.

## The Three-File Test

Give a new team only the following files. They must be able to build a functionally equivalent product and decide whether it behaves correctly.

| File | What the team learns |
| --- | --- |
| `docs/IDEA.md` | The purpose, audience, boundaries and goals |
| `docs/ARCHITECTURE.md` | The parts, responsibilities, constraints and how they fit together |
| `docs/FEATURE.md` | Every observable capability, business rule, exception and expected result |

Keep tentative delivery order in GitHub issue dependencies. A legacy roadmap may supply leads. Check them against current decisions, preserve the file and never require one. Never require the roadmap, original repository, issues, screenshots or external links to understand a behavior. Explain concepts and rules inline. Endpoint names, database layouts and internal algorithms may differ unless compatibility or a specific mechanism is an explicit product requirement. Preserve exact units, limits, formats and semantics that affect users or integrations.

## Find the Full Scope

1. For a new project, use the settled facts from [Shape an Idea](../shape-idea/SKILL.md). Mark approved behavior as required until implemented. Do not turn assumptions or suggestions into commitments.
2. For an existing project, record the reviewed revision in the PR. Read the idea, architecture, existing requirements, owner decisions, release notes and relevant [GitHub discussions](../read-github/SKILL.md). Check current code, tests and actual workflows. An issue's state alone proves neither delivery nor approval. Keep valuable existing detail and avoid a second competing specification.
3. Make a temporary coverage table. List every supported role, platform and entry point. Walk screens, controls, CLI commands, public library operations, API capabilities, configuration, integrations, imports, exports, scheduled jobs and background events where present. Include administrative, recovery and optional flows. Trace each through permissions, state changes, side effects and failure paths. Group equivalent variants and spell out differences.
4. Distinguish verified behavior from intended behavior. Split partially delivered capabilities by outcome or platform. For a known defect, describe the intended result and current gap separately. Exclude abandoned ideas, unreachable stubs and incidental implementation details. Record conflicting evidence or missing decisions as open questions. Continue with everything that can be established.
5. If a companion document is missing, use available evidence, report the missing file and qualify the three-file check. Do not invent intent or expand a documentation request into a product redesign.

## Write and Verify

- Group entries by user goal. Give each independently testable outcome a stable identifier. Preserve identifiers during edits. State shared rules once and refer to them by identifier. Write as much as necessary for coverage.
- Include concrete success and relevant rejection, boundary or recovery examples with observable results. For combinations that change the outcome, use a decision table. Avoid vague claims such as "supports sharing" or "handles errors".
- Check coverage both ways. Map every observed capability and approved requirement to an entry. Map each entry back to evidence or a recorded decision. Keep the evidence map in the review notes so the specification works on its own. Never include secrets, personal data or private discussion transcripts.
- Reread only the three files. For each role and platform, derive acceptance cases without looking at the code. Compare those cases with the actual behavior and approved requirements. Resolve omissions and contradictions. Report unverified paths and open questions instead of claiming complete coverage.
- Run applicable documentation and link checks. In the PR summarize coverage by area, status and unresolved gaps. Do not create a roadmap or tickets for a documentation pass.

## Keep It Current

When behavior changes, update the relevant entries and examples in the same PR. Include changes to defaults, permission boundaries, removed behavior and platform differences. Avoid churn for internal refactors. A targeted change in a legacy repository does not require a whole-product inventory unless requested.
