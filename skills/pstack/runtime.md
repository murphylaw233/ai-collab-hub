# Local integration

Upstream [cursor/plugins pstack](https://github.com/cursor/plugins/tree/21fd23b108e61ccfbc99f48a07a3168dbec8e052/pstack), v0.15.51, MIT. This local port adapts all 60 main skill guides, the playbooks and two role briefs. Optional upstream Benny automation templates are outside the core skill set. No schedule or background watcher is enabled.

All paths below are relative to the installed pstack folder. Inherit the host model and reasoning effort. In AI Collab Hub, follow task mode, sandbox, L2 approvals and structured JSON requirements. Use the path supplied by Codex, DSH (DeepSeek Harness), or the Hub with this skill. In PowerShell set $root to that absolute directory. Python is only needed for the optional local route lookup. For example:

    python "$root/route.py" "修复服务端报错"
    node --disable-warning=ExperimentalWarning "$root/workflows/statechart/scripts/statechart.ts" --help

The second command is the Windows replacement for scripts/statechart. Pass the same arguments to the .ts entrypoint. Use a compatible Node version (22.18+ in v22, or 23.6+). TLC requires Java and a user-provided TLA+ tools jar, Lean proofs require the Lean toolchain. Only run trusted project code. If a dependency is absent, identify the missing check and report what was actually verified.

For PR review and shipping, use the GitHub connector for status, files, CI and review discussions. Use local git for the diff and tests. If requested to watch, use the host's supported scheduled or bounded monitoring mechanism. Do not rely on the upstream Bun watcher, gh, Graphite, or any auto-install. Never claim a check passed if it could not be read. For decision logs use a UTF-8 TSV with the bundled template, plain PowerShell or Python. Record public choices, evidence and outcomes only.

Use the available UI driver to exercise a visible product. For Paper, use project tooling, a staging world and logs for tests when needed. Keep live data and active players safe. Respect project-specific instructions and existing deployment scope. No plugins, daemons or scheduled jobs are required to run ordinary pstack tasks.
