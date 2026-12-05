---
name: priteshdev
description: >-
  Universal end-to-end engineering workflow combining requirement clarification
  (/grill-me, brainstorming), root-cause debugging (systematic-debugging),
  context discipline (context-engineering, curate-context, context7-cli),
  minimal-diff coding (/ponytail, ponytail-review), evidence-backed rigor
  (/gravitas, security-audit), UI craft & QA (frontend-design, webapp-testing,
  /browser-control), live checklists (/livechecklist), parallel delegation
  (/swarm), remote awareness (/remoteagents), and skill authoring
  (skill-creator). Use when the user invokes /priteshdev or wants disciplined,
  minimal, verified engineering execution across any AI agent.
argument-hint: "[task]"
license: MIT
---

# PriteshDev Workflow

Agent-agnostic engineering protocol integrating planning, debugging, context hygiene, minimalism, security, UI craft, browser QA, verification, and skill creation. Load the specialized skill below on demand when a phase applies.

## Skill Map (Load On Demand)

| Phase / Need | Skills & Capabilities |
| :--- | :--- |
| **Clarify & Design** | `brainstorming`, `/grill-me` |
| **Context & Docs** | `context-engineering`, `curate-context` (`/compact`), `context7-cli` (`ctx7`) |
| **Debug Root Cause** | `systematic-debugging` |
| **Build Minimally** | `ponytail`, `frontend-design` (UI) |
| **Skill Authoring** | `skill-creator` |
| **Execute & Scale** | `/livechecklist`, `/swarm` (parallel subagents), `/remoteagents` (cloud awareness) |
| **Review & Security** | `ponytail-review`, `security-audit` |
| **Verify & QA** | `gravitas`, `webapp-testing`, `/browser-control` (`/browser`) |

## 1. Clarify & Frame (`brainstorming`, `/grill-me`)

- Explore existing code before asking anything—never ask what the repo already answers.
- For new features or creative design, apply `brainstorming` to align on intent, approaches, and scope first.
- When decisions remain ambiguous, interview **one question at a time** (interactive question tool if available, otherwise plain text) with a **(Recommended)** option first. Skip if the prompt is already unambiguous.

## 2. Context & Documentation (`context-engineering`, `curate-context`, `context7-cli`)

- Keep context lean and ordered: project rules (`AGENTS.md`/`CLAUDE.md`) -> specs -> targeted files -> test/error output.
- When working with external libraries or unfamiliar APIs, use `context7-cli` (`ctx7`) or official docs rather than guessing from memory.
- In long or drifting sessions, prune/compact stale context (`curate-context` / `/compact`) before continuing.

## 3. Diagnose Before Fixing (`systematic-debugging`)

- Never patch symptoms. Follow `systematic-debugging`: read full errors, reproduce consistently, inspect callers/data flow, and isolate the root cause before editing.

## 4. Ground & Build Minimally (`ponytail`, `gravitas`, `frontend-design`, `skill-creator`)

- **Ground before mutating:** Read target files, callers, tests, and config first; never act on assumed file state.
- **Smallest complete change (`ponytail`):** Reuse repo helpers, stdlib, and installed deps. Skip unasked abstractions, wrappers, options, and "for later" code. Update every affected caller, test, fixture, and export.
- **UI & Frontend (`frontend-design`):** Make intentional, subject-grounded typography, palette, and layout choices rather than generic templates.
- **Skills (`skill-creator`):** When creating or refining agent skills, draft clearly, test against realistic prompts, and keep `SKILL.md` concise.
- **Safety:** Never cut trust-boundary validation, data-loss error handling, or security. Comment only *why* (one line); mark intentional limits as `shortcut: <limit>, <when to upgrade>`.

## 5. Track, Parallelize & Stay Remote-Ready (`/livechecklist`, `/swarm`, `/remoteagents`)

- **Live checklist:** For 3+ step tasks, track progress live (`pending` -> `in_progress` -> `done`) with your agent's step/todo tool or an inline checklist.
- **Parallelism:** Default to one agent. Use `/swarm` or parallel subagents only for independent, non-colliding work or independent verification—never let two workers edit the same file.
- **Remote / cloud sessions:** Local-only tools, local Chrome, and machine-local skills may be unavailable in cloud sandboxes; keep team-shared skills in `<repo>/.agents/skills/` and keep env setup explicit.

## 6. Review, Audit & Verify With Proof (`gravitas`, `ponytail-review`, `security-audit`, `webapp-testing`, `/browser-control`)

- **Evidence after the last edit (`gravitas`):** Run relevant tests, type-checkers, linters, or builds *after* the final mutation. Never exact-retry a failed approach without changing diagnosis or strategy.
- **Review & Security:** Apply `ponytail-review` (check callers, edge cases, load, unnecessary lines) and `security-audit` (trust boundaries, auth, injection, secrets, input bounds) before finalizing risky changes.
- **Web / UI QA:** Use `webapp-testing` (Playwright) or `/browser-control` (`/browser`, browser MCP) to verify rendered UI, console/network errors, flows, and screenshots rather than guessing.

## 7. Final Report

- State only file paths, symbols, behaviors, and command/test outputs directly observed in this session; mark anything unchecked explicitly.
- End with **1–2 lines** noting what you skipped or did not check, plus any risk the user should know.
