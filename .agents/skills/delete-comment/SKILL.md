---
name: delete-comment
description: Audits source comments, removes redundant or stale prose, records decisions, files implementation debt, and tightens the TypeScript comment ratchet. Use when asked to run /delete-comment, review comment debt, or clean comments from a repository area.
---

# Delete comments

Use the requested scope or a coherent batch of remaining comments. Inventory actual comment tokens with a language-aware parser. Inspect comment text alongside the implementation, tests, domain terms in `CONTEXT.md`, and decisions in `docs/adr/`. Treat consecutive lines describing the same thing as one unit of meaning.

- **Tautology**. Delete prose that repeats names, types, assertions, or nearby operations.
- **Stale**. Check the claim against the current code and delete obsolete guidance.
- **Excuse**. Verify the underlying shortcut. Use the repository's tracker convention in [docs/agents/issue-tracker.md](../../../docs/agents/issue-tracker.md) to find an existing issue or file one when authorized. The issue should capture the current behavior, its cost, and a way to verify the fix. Keep the comment until an issue records the debt.
- **Decision Record**. Add the reason, trade-off, and invariant to a relevant ADR or write a new one. Delete the source comment after its meaning is captured. For example, record why a transaction locks an Account before inspecting a nullable slot.

Preserve executable directives, required notices, and generated files that need to stay in sync with upstream tooling. Keep mixed-purpose comments until their relevant details have a destination. Remove whole comment-only lines when safe and preserve whitespace where a comment separates tokens.

Run `pnpm lint:comments --prune` after removing TypeScript comments, then run `pnpm lint:comments`. Pruning only removes baseline entries, and a source comment that changes text or moves to another file is treated as new. Run the relevant tests and report removed whole lines, inline comments, remaining debt, ADRs, and issue links. Count physical comment-only lines separately from code lines with inline comments.
