# Comment review
Review the scoped diff. Identify redundant narration and unclear names. Keep legal text, public contracts, meaningful constraints, and non-obvious external behavior. Suggest changes in review-only tasks. With edit authorization verify that intent and behavior survive each edit.


- Legal or license headers.
- Non-obvious behavior forced by an external dependency, platform, vendor, or protocol we cannot reshape. Surprises in our own code are meat. Kill them and mark the exact symbol `MUST KILL` for rename, extract, type, or rearchitecture that makes the behavior obvious without prose.
- `// prettier-ignore`. Lint suppressions survive only when their rule is faulty, pedantic, or style-only.
- Doc comments that define a public API contract.
- Issue or RFC links that explain a constraint code cannot express.
