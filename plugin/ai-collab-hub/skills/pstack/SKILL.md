---
name: pstack
description: Use on explicit pstack, $pstack, /pstack:name or poteto-mode requests through AI Collab Hub.
---

# pstack via AI Collab Hub

Use the read-only MCP tools on the local or remote Hub. Call `pstack_route` with
`query` or `workflow` (optionally `includeCatalog: true`), then `pstack_read` with
a returned relative `path`. Read only the guides and role references needed.

On `codex_submit`, `dsh_submit`, `codex_followup` or `dsh_followup`, set
`pstack` to a workflow or playbook such as `bug-fix`, or `auto` to route the prompt.
Hub mode, sandbox, approvals, division policy and structured reports take precedence.
