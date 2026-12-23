# AGENTS — .github (github-workflows)

- The fixed status-check contexts — `test (ubuntu-latest)`, `test
  (ubuntu-24.04-arm)`, `test (macos-latest)`, `install-smoke`, `pr-title`,
  `llmlint` — are a contract with branch protection: keep their job names, and
  The `test (macos-latest)` Linux carrier uses `always()` and validates every
  prerequisite result; the native Linux test jobs remain unconditional. Only the
  semantic release policy may authorize omission of the macOS proof; the carrier
  must describe that omission honestly. Keep every protected context reported.
  `tests/workflow-contract.test.mjs` enforces it.
- Tier routing lives in `scripts/gate-tier.mjs` (release-plz's release PR: the
  full sweep; everything else: the affected tier from an explicit base). Change
  the routing there, with a test in `tests/gate-tier.test.mjs`.
- `notignored.yml` is a review artifact, not a gate: no contract job needs it.
- Budget results: every budgets file's budgets are listed in `budget-results.json`
  (the Nx target that saves each report, the recipe and the job that uploads it
  as `budget-check-results-<job>`, or why CI does not measure it). The
  collect-only `budget-results` job reads those uploads on pull requests
  (`ci.yml`) and on pushes to main (`budget-history.yml`); it is not a required
  check. A new budget or measuring job updates that list; the contract test
  holds it.
