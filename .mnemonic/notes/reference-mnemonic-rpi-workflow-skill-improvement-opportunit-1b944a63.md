---
title: >-
  Reference: mnemonic-rpi-workflow skill improvement opportunities from Phase 2
  execution
tags:
  - workflow
  - rpir
  - skill-improvement
  - commit-hygiene
  - phase2
lifecycle: permanent
createdAt: '2026-04-25T07:47:46.589Z'
updatedAt: '2026-12-20T14:19:44.972Z'
role: reference
alwaysLoad: false
project: github-com-danielmarbach-mnemonic
projectName: mnemonic
relatedTo:
  - id: rpir-workflow-design-for-mnemonic-research-plan-implement-re-80b00851
    type: related-to
  - id: delegated-delivery-lessons-running-pi-subagents-workers-and--dab061f9
    type: related-to
memoryVersion: 1
---
# Reference: mnemonic-rpi-workflow skill improvement opportunities from Phase 2 execution

This note captures practical improvements observed while running a full Phase 2 RPIR cycle (research/plan/implement/review/consolidate) with multiple work and memory commits.

## Primary finding

Commit hygiene still needs repeated human reminders for many LLMs, even when RPIR is followed.

The current skill gives good commit-class guidance, but it would be stronger with explicit guardrails that are hard to skip in long sessions.

## Recommended skill improvements

### 1) Add a mandatory "commit hygiene gate" before every work commit

Require a short, explicit sequence in the skill:

1. `git status --short`
2. `git diff -- <target-files>`
3. confirm only intended files are staged
4. commit only those files
5. `git status --short` post-commit

Why: this prevents accidental inclusion of unrelated changes in dirty worktrees.

### 2) Add a required "dirty tree policy" section

The skill should explicitly say:

- never mix unrelated dirty files into the work commit
- if unrelated files exist, stage only exact intended paths
- if uncertain, stop and ask the user whether to split commits

Why: this is the most common failure mode under real branch conditions.

### 3) Strengthen commit-class protocol into a checklist with state transitions

Current classes are strong conceptually (memory -> work -> memory), but should be operationalized:

- mark class as active
- list required artifacts for that class
- block transition to next class until verification evidence is recorded

Why: reduces drift where memory notes or review evidence are skipped under time pressure.

### 4) Add a "verification evidence block" requirement to the review stage

Require storing concrete command evidence in review artifacts:

- command run
- pass/fail outcome
- key counts (e.g., tests passed)

Why: ensures review notes are auditable and not summary-only.

### 5) Add a "closeout consolidation template" for permanent notes

When closing a phase, require two durable captures by template:

- permanent decision note (what was decided and why)
- permanent summary note (what shipped, what was verified, final status)

Why: improves consistency and discoverability of completed work.

### 6) Add branch-finish handshake guidance

At workflow end, explicitly route to branch-finalization options (merge/PR/keep/discard) and require a clean status check first.

Why: avoids ambiguity after implementation is done.

### 7) Add optional anti-brittleness guidance for dogfooding checks

If dogfooding produces advisory-only failures, require root-cause classification:

- product regression vs. heuristic brittleness
- if heuristic brittleness, update check logic and re-verify

Why: prevents overfitting product code to brittle quality gates.

## Suggested concrete additions to skill text

- Add a "Commit Hygiene Checklist" subsection under Implement + Consolidate stages.
- Add a "Dirty Worktree Safety Rules" block near Commit Discipline.
- Add a "Phase Closeout Checklist" requiring decision+summary permanent notes and branch-finish handoff.

## Expected impact

- Fewer accidental mixed commits
- More consistent evidence-backed reviews
- Better reliability across weaker/less disciplined models
- More predictable phase completion quality

### 8) Require fresh-context subagent for review (implemented 2026-05-09)

Previous review phase made subagent dispatch optional ("for non-trivial work"). The implementer's own context is contaminated — they designed the code, so they see intent rather than behavior. The recall diagnostics review passed I/O violations, missed schema descriptions, and missed tests, all caught only after review during dogfood verification.

Changes:

- Review section header now says "Fresh-Context Subagent Required"
- Removed optional language; review always dispatches a fresh subagent
- Added adversarial posture mandate: assume violations exist, prove they don't
- Added three review subsections: A) constraint violation hunting, B) deliverable completeness, C) fresh verification
- Added constraint checklist template (plan constraint → status → evidence)
- Review handoff template now includes adversarial mandate with 6-point instructions and constraint checklist
- Removed the old self-review checklist that could be done in same context

### Items 1 to 7 implemented (2026-10-11, shipped with 1.0.0)

- 1 Commit hygiene gate: six steps including `git diff -- <paths>` and `git diff --cached --stat` under Commit Discipline.
- 2 Dirty worktree safety rules: named block, with the autonomous-mode variant (leave unrelated files unstaged and record them in the apply note).
- 3 Commit-class transitions: table of class, required artifacts and exit gate.
- 4 Verification evidence block: already present since 0.4x, kept.
- 5 Closeout templates: kept, plus a Phase closeout checklist in closeout-templates.md referenced from Consolidate.
- 6 Branch-finish handshake: new stage 6 Finish (clean status, commits by class, open PR / merge / keep / discard, never push, merge, tag or publish without authorization, option recorded in the summary note).
- 7 Anti-brittleness for heuristic checks: Review D classifies failing advisory or heuristic quality checks as product regression or heuristic brittleness; worded generically because the skill ships to users who have no dogfood packs.
- New: Autonomous mode. When the user explicitly authorized autonomous delivery, the Research to Plan and Plan to Implement handoffs become recorded checkpoints; stops remain for scope changes, authority changes and materially different readings. Added because this skill's mandatory handoffs conflicted with an explicit autonomy grant during the 1.0.0 run.
- The MCP prompt `mnemonic-rpi-workflow` mirrors the new stage and mode; its integration test asserts both headings.

### Evidence-based trim (2026-12-20)

Tested the skill against leaner variants in fresh sessions on Claude Sonnet 5.5 and GPT-6.3 Astra, scoring tool calls, notes and Git history rather than model summaries.

- Shipped: dropped the exact-word demands ("avoid duplicates", "self-check"), removed the Canonical Graph and Examples, and added one reminder to research first and stop twice outside autonomous mode. 3,591 to 3,471 tokens.
- Graph and examples alone were not safe to remove: without them Sonnet edited a one-line fix directly in 6/6 runs. With the reminder it stopped in 2/2; the current skill stopped 0/2.
- Kept the full review principles: shortening them dropped Sonnet catching a reviewer-missed contact-data leak from 4/5 to 1/5 (1/3 with the security line restored).
- Kept regression provenance in SKILL.md: moving it to closeout-templates.md lowered complete provenance from 10/12 to 7/12, because the template is often not opened.
- Kept the cardinal rule in the review handoff: removing it made reviewers stop flagging constraints the apply note silently omitted (Sonnet 2/2 to 0/2).
- Kept commit classes and the hygiene gate: without them Sonnet committed the workflow note with the code.
- Open gap, not addressed: with both the old and new skill, a Sonnet orchestrator told to "start the review phase" often reviewed the change itself and then dispatched a fixer instead of a fresh reviewer (current 2/2, trimmed 2/3).
