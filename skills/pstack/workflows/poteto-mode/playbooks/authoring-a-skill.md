Apply the [Codex & DSH contract](../../../SKILL.md). Treat delegation as local passes by default. Git writes and external actions only when requested.

### Authoring or modifying a skill

**You own the skill's voice.**

1. Use the installed skill-creator guide to author and validate the requested skill.
2. Validate the skill: frontmatter has `name` and `description`, referenced files exist, cross-skill links resolve.
3. Test cases if structural. Skip if subjective.
4. Only if the user requested a PR, use the Opening a PR playbook.

When in doubt, delete. Keep only prose that changes a decision. Tell it to do the thing and skip the reason. Explain only when the rule is confusing without one. Match tone to scope. Point at structural sources (types, READMEs, config) per the **encode-lessons-in-structure** principle skill. Delegate to other skills by path. Don't restate. A workflow you keep hitting but isn't captured → propose a new skill.

**Reply:** summary of the skill, key design decisions, validation notes.
