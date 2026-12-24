Apply the [Codex & DSH contract](../../../SKILL.md). Treat delegation as local passes by default. Git writes and external actions only when requested.

# Worktree audit
Check the requested repository with git worktree list --porcelain. For each candidate verify absolute path, HEAD, branch, merge state, tracked, untracked and ignored files and known active use. Do not infer inactivity from age. Report uncertainty. Preserve active, dirty or unverified trees. Remove only specifically authorized, validated clean candidates with git worktree remove. Never force removal, delete branches, purge caches or traverse unrelated user data. Re-list the worktrees and state the result.
