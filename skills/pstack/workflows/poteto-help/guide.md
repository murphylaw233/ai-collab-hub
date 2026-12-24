[Codex & DSH execution rules](../../SKILL.md) apply. Use local passes by default. Read the relevant references only.

# pstack help
Give examples in the user's language. The single entry is $pstack. Examples include "$pstack 修复一次崩溃并验证", "$pstack interrogate 审查当前 diff", "$pstack perf-issue 分析掉刻", "$pstack arena 比较两个设计". Explain only the requested capability. Browse ../../catalog.md as needed. Inherit current ChatGPT settings. No setup step. For environment limitations see ../../runtime.md.
| The user wants to | Skill |
|---|---|
| Do any non-trivial task with rigor | [`/poteto-mode`](../poteto-mode/guide.md) |
| Check that the agent understood their goal and the problem before it starts | [`/in-your-own-words`](../in-your-own-words/guide.md) |
| Get a prompt rewritten deeper, not bigger, before sending it: what a top professional would add, their raw material and methods, and an outside check. It returns the prompt and doesn't do the task | [`/sharpen`](../sharpen/guide.md) |
| Learn the expert words for what they're building, including words borrowed from neighboring fields, with every cited source checked, and get their description rewritten with them | [`/reframe`](../reframe/guide.md) |
| Know how code works now, or where new code should live | [`/how`](../how/guide.md) |
| Know why code is shaped this way, or where a number came from | [`/why`](../why/guide.md) |
| Understand a change or subsystem, explained plainly | [`/teach`](../teach/guide.md) |
| Catch up on their own recent work on a topic | [`/recall`](../recall/guide.md) |
| Catch up on what changed in this chat since their last message, in plain words and small visuals, with every item waiting on them listed and decidable from the reply alone | [`/ketchup`](../ketchup/guide.md) |
| Catch up like `/ketchup`, in a short subtitled video of slides, with the waiting calls as text under it | [`/ketchup-video`](../ketchup-video/guide.md) |
| Know what a small diff could break outside itself | [`/blast-radius`](../blast-radius/guide.md) |
| Settle types and module shape before code that crosses a function boundary | [`/architect`](../architect/guide.md) |
| Get several attempts at one brief, merged into the best one | [`/arena`](../arena/guide.md) |
| Run parallel checks over slices, or race workers, in scoped passes | [`/swarm`](../swarm/guide.md) |
| Review a diff from different angles and try to break it | [`/interrogate`](../interrogate/guide.md) |
| Fix a bug test-first when a cheap local test exists | [`/tdd`](../tdd/guide.md) |
| Apply TypeScript rules to `.ts` or `.tsx` work | [`/typescript-best-practices`](../typescript-best-practices/guide.md) |
| Strip comments before review, using a reviewer that didn't write them | [`/no-comments`](../no-comments/guide.md) |
| Clean AI tells out of prose | [`/unslop`](../unslop/guide.md) |
| Write docs, an RFC, a README, a PR description, or a commit message to a standard | [`/technical-writing`](../technical-writing/guide.md) |
| Hear the last reply again in plain words | [`/bro`](../bro/guide.md) |
| Give agents a scripted way to drive the app and prove behavior | [`/create-verification-skill`](../create-verification-skill/guide.md) |
| Bring a verification skill and its feature map back in line with the app | [`/maintain-verification-skill`](../maintain-verification-skill/guide.md) |
| Formally verify a race, invariant, or other property that tests rarely reach | [`/create-formal-verification-skill`](../create-formal-verification-skill/guide.md) |
| Bring a formal verification back in line after the code it covers changed, and learn whether a failure is drift or a bug | [`/maintain-formal-verification-skill`](../maintain-formal-verification-skill/guide.md) |
| Show a TLA+ model or a Lean 4 proof as Mermaid charts, with the shortest path to each rule break or unproven gap | [`/statechart`](../statechart/guide.md) |
| Vet a performance number before reporting or acting on it | [`/benchmark-checklist`](../benchmark-checklist/guide.md) |
| Run a large or cross-cutting change, or one to review after stepping away | [`/figure-it-out`](../figure-it-out/guide.md) |
| Keep a decision log during a run, and review it afterward | [`/show-me-your-work`](../show-me-your-work/guide.md) |
| Pick a model for each role and a reasoning budget | [`/setup-pstack`](../setup-pstack/guide.md) |
| Turn their own working habits into a personal mode skill | [`/automate-me`](../automate-me/guide.md) |
| Turn what a finished task taught into skill edits | [`/reflect`](../reflect/guide.md) |
| Stop agents from repeating the same mistakes in this repo | [`/correct`](../correct/guide.md) |
| Audit agent-facing prose, replace enforceable rules with code and checks, and prune the rest by blinded ablation | [`/no-prose`](../no-prose/guide.md) |
