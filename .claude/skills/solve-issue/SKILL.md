---
name: solve-issue
description: Take one GitHub issue of this repository from reading to a merged pull request (branch, plan, build, checks, PR, CI, merge, issue comment). Use when asked to solve, fix, implement, or work on an issue, or to pick the next issue.
argument-hint: "<issue number>"
---

# Solve an Issue

The owner's workflow for one issue, end to end. The rules behind it are in `.claude/rules/owner-workflow.md`.

1. **Read.** Read the issue, its comments, and linked issues or pull requests (`gh api repos/{owner}/{repo}/issues/<n>` and `/comments`). Note decisions the owner already made in comments; they win over the issue body.
2. **Scope.** One issue per branch and pull request. If the issue is large, split it into parts and say which part this pull request covers; leftover parts stay in the issue (or new issues), never in a `TASKS.md`.
3. **Branch.** Branch from the latest default branch (`main`).
4. **Plan.** For work that spans several files or steps, follow `/feature-conductor` and `/agent-workflows` (at most 2 agents at a time). Read the docs and ADRs the change touches (`CLAUDE.md`, "Where to Look").
5. **Build.** Follow the Non-Negotiables in `CLAUDE.md`. Task rules go in `packages/domain`; run `make contracts` after contract or domain type changes and `make wasm` after domain code changes. Add tests for every rule you add. Update the docs the change affects (`docs/*.md`, app READMEs, `docs/env.md` for new variables). No compatibility code for old data or names.
6. **Check.** `make check` (see `/sandbox-setup` on a fresh machine). Run `make native-check` when you touch `apps/dap`, `apps/apk`, `apps/ios`, or `packages/native`, and `make test-db` when you touch `packages/database` or `packages/core` services. Say which checks could not run and why.
7. **Commit.** Conventional commit subject with the issue: `feat: <what> (#<n>)`, `fix: ...`, `docs: ...`, `chore: ...`. No em-dashes.
8. **Pull request.** Title like the commit subject. Body: what changed, why, how it was checked, what is left; `Closes #<n>` only when the issue is finished.
9. **CI.** Watch every job, including the Android job of `native.yml`. Fix real failures; re-run a transient one once.
10. **Merge.** Squash merge as soon as CI is green, without waiting for review.
11. **Close the loop.** If the issue stays open, comment what is done and what is left. File new issues for follow-ups you found. Note anything that needs a real device or the owner's accounts (for example "not device-tested").
