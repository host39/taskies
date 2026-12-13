# AGENTS.md

Instructions for AI coding agents working in this repository. Claude Code reads the same rules from `CLAUDE.md` and `.claude/`; every other agent follows them too.

## Read First

1. [CLAUDE.md](./CLAUDE.md): what Taskies is, the commands that verify work, the package map, and the Non-Negotiables.
2. [.claude/rules/owner-workflow.md](./.claude/rules/owner-workflow.md): the owner's standing rules for issues, pull requests, merging, compatibility, writing, and privacy. They apply to every change.
3. The other files in [.claude/rules/](./.claude/rules/): each starts with a `paths:` list; follow a rule whenever you touch a file that matches it (a rule without `paths:` always applies).

## Skills

[.claude/skills/](./.claude/skills/) holds step-by-step procedures. Open the matching `SKILL.md` before doing that kind of work:

| Skill | When |
| --- | --- |
| `solve-issue` | Any GitHub issue, from reading it to a merged pull request |
| `sandbox-setup` | A fresh machine, or a check that fails for a missing tool or service |
| `repin-rsauth` | Moving the pinned RSAuth commit |
| `add-domain` | A new domain end to end (entity to web client) |
| `architecture` | Where code belongs; layer boundaries |
| `api-response-patterns` | API routes, contract DTOs, Zod schemas, Bruno asserts |
| `bruno-tests` | Bruno API tests |
| `dotted-error-messages` | Logs and infrastructure errors |
| `agent-workflows` | Several agents, reviews, model choice, CI jobs |
| `feature-conductor` | A feature that spans several files or steps |
| `version-bump` | Only when the owner asks for a new version |
| `undraw-illustrations` | Only when the owner asks for illustrations |

## Before You Finish

Run `make check` (and the narrower checks `CLAUDE.md` lists for what you touched). Say which checks could not run and why; never skip or weaken a test or lint to pass.
