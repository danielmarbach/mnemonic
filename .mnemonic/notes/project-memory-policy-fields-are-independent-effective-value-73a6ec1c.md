---
title: Project memory policy fields are independent; effective values reported (#417)
tags:
  - policy
  - scope
  - protected-branches
  - design
  - decision
lifecycle: permanent
createdAt: '2026-12-05T16:59:45.919Z'
updatedAt: '2026-12-05T16:59:51.843Z'
role: decision
alwaysLoad: false
project: github-com-danielmarbach-mnemonic
projectName: mnemonic
relatedTo:
  - id: project-memory-policy-defaults-storage-location-f563f634
    type: derives-from
memoryVersion: 1
---
Decision (issue #417, branch fix/independent-policy-scope): saved project memory policy fields are independent.

- `defaultScope` is optional in `ProjectMemoryPolicy`. The setter no longer writes `"project"` when another field is set, and the config loader reads a missing or invalid value as unset instead of `"project"`. A saved scope is always a deliberate choice, so the scope-conflict guard (#353) and the unadopted-project ask (`resolveWriteScope`) keep their meaning.
- `set_project_memory_policy` accepts `clear: [field...]` (`CLEARABLE_POLICY_FIELDS`). Setting and clearing the same field is an error. Clearing every field deletes the policy entry, so `!policy` checks (attached-vault skipCheck, "Policy: none") stay accurate.
- Both policy tools return `effective` (`writeScope`, `consolidationMode`, `protectedBranchBehavior`, `protectedBranchPatterns`) from `resolveEffectivePolicy`, in structured and text output. Saved fields show only what is stored.
- `resolveProtectedBranchBehavior`: saved behavior wins; otherwise `allow` only when the policy saves a `defaultScope` and no patterns (legacy compat from #51, when policies held only a scope); otherwise `ask`. Before this, any saved policy meant `allow`, so saving only patterns turned protection off.
- No migration: scopes invented before the fix can't be told apart from chosen ones. Users clear them with `clear: ["defaultScope"]`.
