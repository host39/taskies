---
name: shape-idea
description: Ideation for a new project. Turn a long, messy transcript of the owner thinking aloud into docs/IDEA.md, docs/ARCHITECTURE.md and docs/FEATURE.md. Use before any ticket or code exists.
---

# Shape an Idea

The input is a transcript with speech errors, repetition, changes of mind and side topics. The output is three files that hold the whole idea and nothing that the owner did not mean. This skill only designs. It writes no code and files no tickets.

Run it with the largest model that the owner selected for the session, such as Fable, or Mythos when a person chose it by hand. Follow [models and tokens](../../shared/MODELS.md) for helpers.

The owner can start it with this request.

```text
Follow .claude/skills/shape-idea/SKILL.md for <REPOSITORY_URL>. The transcript is attached.
```

The [working agreement](../../DEVELOPMENT.md) and the target's own instructions apply together with this page.

## Read Everything First

1. Read the whole transcript before you write or ask anything. A later sentence often answers an earlier doubt.
2. Read the [speech and writing preferences](../../shared/WRITING.md), [platform scope](../ship-change/PLATFORMS.md), the [architecture rules](../code-quality/ARCHITECTURE.md) and what the repository already holds. For an existing or an empty repository, follow [bootstrap](../bootstrap-project/SKILL.md) and keep what works.
3. Keep the transcript and your notes out of the repository. They hold side talk and names of other people.

## Collect the Facts

Work through a private list of facts. It is the only source for the three files.

1. **Split.** Number the transcript in parts, by its timestamps or about every 300 words.
2. **Correct.** List each word that looks wrong, what it probably means and why. Use the sentences around it and the known words in the preferences. Fix what is clear. What stays unclear becomes a question. Never turn a word into something that the context does not support.
3. **Extract.** Go part by part and write down each single statement with its part number and a short quote. Keep the owner's reason with its fact. Mark its kind, which is goal, user, ability, rule, number, limit, constraint, technology, exclusion, order or side topic. Do not summarize yet. The middle of a long transcript deserves the same care as its start.
4. **Settle.** Group the statements by subject and decide how they relate.

   | The owner | Then |
   | --- | --- |
   | Changes their mind ("actually seven days, not fourteen") | The later statement counts. Mark the earlier one as replaced. |
   | Adds to it ("one library now, but allow more later") | Both count. |
   | Wonders ("maybe", "I guess", "not sure") | It is no decision. It becomes a question, or an assumption when little depends on it. |
   | Talks about something else, or tells a joke only to reject it | Drop it, and keep it out of every file. |
   | Says "ask me" | It is always a question. |

5. **Compare** each fact with the standing rules. When one meets a "never" rule, such as an iPhone app, the rule stays and the conflict goes into the questions. Do not follow either side in silence.
6. **Walk through a day.** Compare the facts with each other too, above all the numbers. Follow one real day of each role. A hold of 24 hours does not work in a shop that opens once a week, and only such a walk shows it.

## Ask Once

Rank the open points by how much depends on them and how unsure they are. Ask up to seven in one round, each with the quote, the possible meanings and your recommendation. Use a decision card where one exists. Write everything smaller down as an assumption with its default, so that the owner can change it. Put the answers into the list of facts.

## Choose the Architecture

Choose the best way to build this idea as of today. Start from the owner's stacks and the [template](https://github.com/atb00ker/template-rust-init), and leave them only when a requirement needs it. Say which one. Check versions, support and project status on the web and note the date. Apply [ARC-01](../code-quality/ARCHITECTURE.md#choose-the-architecture), so every part serves a requirement of today.

## Write the Files

Give each fact one home and link to it from the other files. Write plain, dense sentences. Short means fewer words for each fact, never fewer facts.

**`docs/IDEA.md`** says what the application should be. It holds what the owner said or answered, and assumptions that are marked as such.

| Section | Content |
| --- | --- |
| The Idea | What it is, for whom and why, in one paragraph |
| Who Uses It | The roles and what each may do |
| What It Does | Abilities in the order of use, each with a number and as one sentence with "must" |
| Rules | Business rules, numbers and limits, with defaults and who can change them. What the owner left open is an assumption |
| Platforms and Constraints | Platforms in order, technology that the owner named, hosting, privacy, offline use, languages |
| Not Doing | What the owner ruled out |
| Later | What the owner put off |
| Assumptions | Defaults that you chose for small gaps |
| Open Questions | Empty when the round is answered. A question that stays blocks the tickets it touches |
| Words | Terms of the subject and their meaning |
| What to Validate | Two to five complete flows that prove the idea works |

**`docs/ARCHITECTURE.md`** says how it is built. The review compares the code with it, so it describes the target and no history.

| Section | Content |
| --- | --- |
| Priorities | Three to five qualities that win a conflict, in order, each with its reason in the idea |
| Constraints | The constraints that shape the design, explained inline with optional references |
| Context | Users, other systems and the border of the application |
| Domain Model | The records with their rules, what changes together, and the words for them |
| Apps and Packages | Each one with its purpose, its reason to exist and what it may depend on |
| Data | Storage, sync, conflicts, deletion, backup and restore |
| Interfaces | API style, sign-in, contracts between server and clients |
| Shared Concerns | Security, privacy, logs, errors, performance checks, tests, languages, accessibility |
| Deployment | How it runs and how apps are released |
| Decisions | Each engineering choice with a number, its reason, the rejected options and the date it was checked. Name what you could not read or verify |
| Risks | What can go wrong and what is still unknown. An unknown that the design depends on becomes a step that proves it early |

**`docs/FEATURE.md`** defines every approved observable outcome. Follow [Document features](../document-features/SKILL.md) for the format and three-file test. Expand each numbered ability into testable behavior. Include exceptions, meaningful variations and acceptance examples. Keep delivery order for GitHub issues. Write no roadmap file or tracker.

Preserve older documents and existing links unless the owner requests migration. Include essential facts in the three files so a reader can use them independently.

Identify engineering choices in the architecture. Keep the idea and architecture concise. The feature specification has no word limit.

## Check With Fresh Eyes

Give the three files, the list of facts and the transcript to a reader that did not write them. It answers four questions, and you fix what it finds.

1. Is every fact in a file, or marked as replaced, dropped or open?
2. Does every sentence of the idea come from a fact, and every choice in the other files from a fact, a rule or a marked decision?
3. Does any replaced fact or side topic appear?
4. Do the three files agree with each other and with the standing rules? Can a reader derive every acceptance case using only those three files?

One check and one round of fixes is enough. Look only at the fixed parts after that.

## Finish

You are done when the four answers are clean and each question is answered or written down. Show the owner the three files, the assumptions and what is still open. Deliver the files through a pull request that the owner reads and merges, and stop. [Tickets](../create-tickets/SKILL.md) come next, when the owner asks.
