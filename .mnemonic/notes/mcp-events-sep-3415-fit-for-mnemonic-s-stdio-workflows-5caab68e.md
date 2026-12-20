---
title: MCP Events (SEP-3415) fit for mnemonic’s stdio workflows
tags:
  - mcp
  - events
  - ux
lifecycle: temporary
createdAt: '2026-12-20T13:29:26.597Z'
updatedAt: '2026-12-20T13:29:26.597Z'
role: research
alwaysLoad: false
project: github-com-danielmarbach-mnemonic
projectName: mnemonic
memoryVersion: 1
---
Investigation at 04ad1f2 recommends deferring Events until a subscribing client has a concrete use, such as invalidating a visible memory panel. This is a recommendation, not an adopted decision.

The installed server SDK 2.6.0 marks Events experimental and requires protocol 2026-07-28 or newer. Emit-only delivery is process-local, so another stdio session’s writes and external Git changes are invisible without additional detection. Branch changes are detected on tool calls in src/helpers/project.ts. Prefer request progress for slow sync phases and actionable tool results for partial failures. A future opt-in project-scoped invalidation should use existing signals, omit note content, and never require a watcher or change tool correctness.
