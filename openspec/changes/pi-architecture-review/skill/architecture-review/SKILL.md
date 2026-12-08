---
name: architecture-review
description: Review a code change for architecture constraints using prepared Osana Py spatial snapshots and CodeTracker v2 history evidence. Use whenever a user asks for commit-level architecture review, dependency change analysis, potential impact paths, or historical evolution evidence for a base/head change.
---

# Architecture Review (Installed Skill Mirror)

The active portable skill lives in `.agents/skills/architecture-review/SKILL.md` together with:
- `.agents/skills/architecture-review/references/backend-pitfalls.md`
- `.agents/skills/architecture-review/references/evidence-protocol.md`

Companion skills installed in `.agents/skills/`:
- `.agents/skills/architecture-review-audit/SKILL.md`
- `.agents/skills/commit-evolution-context/SKILL.md`
- `.agents/skills/architecture-prepare/SKILL.md` (`disable-model-invocation: true`)

Prompt templates installed in `.pi/prompts/`:
- `.pi/prompts/arch-check.md` (`/arch-check`)
- `.pi/prompts/arch-finding.md` (`/arch-finding`)
- `.pi/prompts/arch-audit.md` (`/arch-audit`)
- `.pi/prompts/pr-arch.md` (`/pr-arch`)
- `.pi/prompts/arch-rules-draft.md` (`/arch-rules-draft`)
