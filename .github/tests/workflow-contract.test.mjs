// The CI workflow contract, read from the parsed workflow files:
//
//   * the fixed status-check contexts branch protection names are each reported
//     by exactly one job, on every pull request — no `if`, `needs`, path filter
//     or skippable step can leave one unreported;
//   * the gate job derives its tier and base explicitly, and — driven from a
//     synthetic event through the real router, the gate step's own script and
//     the real justfile (Nx stubbed to record its call) — runs the full sweep on
//     release-plz's release pull request and the affected tier on every other
//     pull request and on a push to main, with a failing sweep failing the job;
//   * the release re-gate in publish.yml is the full sweep over every project;
//   * the pool-maintenance budget runs after every gate leg on the release PR's
//     full sweep only, and no contract job or gate recipe runs it;
//   * notignored is a workflow and job of its own, outside the contract;
//   * every budget is listed in .github/budget-results.json, and each measured
//     one's report is saved, uploaded whatever the check said, and collected by
//     a collect-only budget-results job on every pull request and, in a run of
//     its own, on every push to main — a job no required check waits for.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "../tooling/node_modules/yaml/dist/index.js";
import {
  Evaluator,
  Lexer,
  Parser,
  data,
} from "../tooling/node_modules/@actions/expressions/dist/index.js";
import { truthy } from "../tooling/node_modules/@actions/expressions/dist/result.js";
import { interpolate } from "../macos-graph.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const workflowsDir = join(repo, ".github/workflows");
const workflows = Object.fromEntries(
  readdirSync(workflowsDir)
    .filter((f) => f.endsWith(".yml"))
    .map((f) => [f, parse(readFileSync(join(workflowsDir, f), "utf8"))]),
);
const scratch = [];
after(() =>
  scratch.forEach((d) => rmSync(d, { recursive: true, force: true })),
);
const tempDir = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
};

// The fixed context contract, and the workflow file that reports each.
const CONTRACT = {
  "test (ubuntu-latest)": "ci.yml",
  "test (ubuntu-24.04-arm)": "ci.yml",
  "test (macos-latest)": "ci.yml",
  "install-smoke": "ci.yml",
  "pr-title": "pr-title.yml",
  llmlint: "llmlint.yml",
};
// Every target the gate ran before the project graph, by its graph name.
const GATE_TARGETS = [
  "format-check",
  "lint",
  "typecheck",
  "test",
  "build",
  "doc",
  "release-check",
  "coverage",
  "supply-chain",
  "budgets",
];

/** The status-check contexts a job reports: its name (or id), expanded over a literal `matrix.os`. */
function contexts(id, job) {
  const name = job.name ?? id;
  if (!name.includes("${{ matrix.os }}")) return [name];
  return job.strategy.matrix.os.map((os) =>
    name.replaceAll("${{ matrix.os }}", os),
  );
}

const allJobs = Object.entries(workflows).flatMap(([file, wf]) =>
  Object.entries(wf.jobs ?? {}).map(([id, job]) => [file, id, job]),
);
const contractJobs = allJobs.filter(([, id, job]) =>
  contexts(id, job).some((c) => c in CONTRACT),
);

test("each fixed context is reported by exactly one job, in its workflow", () => {
  for (const [ctx, file] of Object.entries(CONTRACT)) {
    const reporters = allJobs
      .filter(([, id, job]) => contexts(id, job).includes(ctx))
      .map(([f, id]) => `${f}:${id}`);
    assert.equal(
      reporters.length,
      1,
      `${ctx} must be reported by exactly one job (found: ${reporters.join(", ") || "none"})`,
    );
    assert.ok(
      reporters[0].startsWith(`${file}:`),
      `${ctx} is reported from ${file}`,
    );
  }
});

test("every contract workflow runs on every pull request to the default branch", () => {
  const ci = workflows["ci.yml"].on;
  assert.equal(
    ci.pull_request,
    null,
    "ci.yml's pull_request trigger carries no paths/branches/types filter",
  );
  assert.deepEqual(ci.push, { branches: ["main"] });
  for (const file of ["pr-title.yml", "llmlint.yml"]) {
    const pr = workflows[file].on.pull_request;
    assert.deepEqual(
      Object.keys(pr),
      ["types"],
      `${file} filters pull requests by activity type only`,
    );
    for (const type of ["opened", "synchronize", "reopened"])
      assert.ok(pr.types.includes(type), `${file} runs on ${type}`);
  }
});

// The one conditional step a contract job may carry: the upload of its saved
// budget report, which runs after the gate on `always()` and so can neither skip
// the gate nor turn its result green. The budget-results tests below hold it.
const isBudgetUpload = (step) =>
  step.uses?.startsWith("actions/upload-artifact@") &&
  String(step.with?.name ?? "").startsWith("budget-check-results-") &&
  /\balways\(\)/.test(step.if ?? "") &&
  step["continue-on-error"] === undefined;

test("no condition, dependency or skippable step can leave a contract job unreported or green", () => {
  assert.equal(
    contractJobs.length,
    5,
    "Linux matrix, Mac carrier, install-smoke, pr-title, llmlint",
  );
  for (const [file, id, job] of contractJobs) {
    if (id === "macos-result") {
      assert.equal(job.if, "always()");
      assert.deepEqual(job.needs, ["macos-policy", "macos-test"]);
    } else {
      for (const key of ["if", "needs"])
        assert.equal(
          job[key],
          undefined,
          `${file}:${id} must not set \`${key}\``,
        );
    }
    assert.equal(
      job["continue-on-error"],
      undefined,
      `${file}:${id} must not soft-fail`,
    );
    if (job.strategy)
      assert.equal(
        job.strategy["fail-fast"],
        false,
        `${file}:${id}'s matrix must not cancel siblings`,
      );
    for (const step of job.steps.filter((x) => !isBudgetUpload(x))) {
      assert.equal(
        step.if,
        undefined,
        `${file}:${id} step ${step.name ?? step.uses} must not be conditional`,
      );
      assert.equal(
        step["continue-on-error"],
        undefined,
        `${file}:${id} step ${step.name ?? step.uses} must not soft-fail`,
      );
    }
  }
});

const gateJob = workflows["ci.yml"].jobs.test;
const gateSteps = gateJob.steps.filter((s) => !isBudgetUpload(s));
test("the one PR Mac job retains the same complete gate assertions as the Linux jobs", () => {
  assert.deepEqual(workflows["ci.yml"].jobs["macos-test"].steps, gateSteps);
});

test("the gate job derives its tier explicitly from full history and runs the gate recipe at it", () => {
  const steps = gateSteps;
  const checkout = steps.find((s) => s.uses?.startsWith("actions/checkout@"));
  assert.equal(
    checkout?.with?.["fetch-depth"],
    0,
    "full history, so the merge base resolves",
  );
  const router = steps.find((s) => s.id === "tier");
  assert.equal(router?.run, "node .github/scripts/gate-tier.mjs");
  const gate = steps.at(-1);
  assert.equal(gate.run, 'just check "$TIER"');
  assert.deepEqual(gate.env, {
    TIER: "${{ steps.tier.outputs.tier }}",
    NX_BASE: "${{ steps.tier.outputs.base }}",
  });
  assert.ok(steps.indexOf(router) < steps.indexOf(gate));
});

const realJust = spawnSync("bash", ["-c", "command -v just"], {
  encoding: "utf8",
}).stdout.trim();
const journeySkip = !realJust && "just is not on PATH";

/**
 * The real justfile in a scratch root whose tools/nx records each Nx call (and
 * exits with GATE_NX_EXIT) instead of running it, and whose tools/nx-base.sh
 * prints NX_BASE — so a workflow step's own script drives the real recipes.
 */
function gateSandbox() {
  const dir = tempDir("gate-journey-");
  mkdirSync(join(dir, "tools"));
  mkdirSync(join(dir, "bin"));
  writeFileSync(
    join(dir, "justfile"),
    readFileSync(join(repo, "justfile"), "utf8"),
  );
  const record = join(dir, "nx-calls");
  writeFileSync(
    join(dir, "tools/nx"),
    `printf '%s\\n' "$*" >> "$GATE_NX_RECORD"\nexit "\${GATE_NX_EXIT:-0}"\n`,
  );
  writeFileSync(join(dir, "tools/nx-base.sh"), 'printf "%s\\n" "$NX_BASE"\n');
  writeFileSync(
    join(dir, "bin/just"),
    '#!/usr/bin/env bash\nexec "$GATE_REAL_JUST" --justfile "$GATE_ROOT/justfile" --working-directory "$GATE_ROOT" "$@"\n',
  );
  chmodSync(join(dir, "bin/just"), 0o755);
  /** Run a script as Actions runs `shell: bash`; returns its status and each Nx call. */
  return (script, env = {}) => {
    rmSync(record, { force: true });
    const out = spawnSync(
      "bash",
      ["--noprofile", "--norc", "-eo", "pipefail", "-c", script],
      {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${join(dir, "bin")}:${process.env.PATH}`,
          GATE_NX_RECORD: record,
          GATE_REAL_JUST: realJust,
          GATE_ROOT: dir,
          ...env,
        },
      },
    );
    const calls = existsSync(record)
      ? readFileSync(record, "utf8").trim().split("\n").filter(Boolean)
      : [];
    return { status: out.status, stderr: out.stderr, calls };
  };
}

/** An Nx call's mode, its --base, and the targets after `-t`. */
function parseNx(line) {
  const [mode, ...args] = line.split(" ");
  const base = args
    .find((a) => a.startsWith("--base="))
    ?.slice("--base=".length);
  const t = args.indexOf("-t");
  const targets =
    t < 0 ? [] : args.slice(t + 1).filter((a) => !a.startsWith("--"));
  // Project filters: every flag but the base and the output style.
  const filters = args.filter(
    (a) =>
      a.startsWith("--") &&
      !a.startsWith("--base=") &&
      !a.startsWith("--output-style="),
  );
  return { mode, base, targets, filters };
}

// A throwaway history: origin/main at M2, a feature branch F1 forked from M1.
let history;
before(() => {
  const dir = tempDir("gate-history-");
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
      { cwd: dir, encoding: "utf8" },
    ).trim();
  git("init", "-q", "-b", "main");
  const commit = (msg) => (
    git("commit", "-q", "--allow-empty", "-m", msg),
    git("rev-parse", "HEAD")
  );
  const m1 = commit("m1");
  const m2 = commit("m2");
  git("update-ref", "refs/remotes/origin/main", m2);
  git("switch", "-q", "-c", "feature", m1);
  commit("f1");
  history = { dir, m1, m2 };
});

/** Route a synthetic event through the real router and return what it writes to GITHUB_OUTPUT. */
function route(eventName, payload) {
  const dir = tempDir("gate-event-");
  const event = join(dir, "event.json");
  const output = join(dir, "output");
  writeFileSync(event, JSON.stringify(payload));
  writeFileSync(output, "");
  const out = spawnSync("node", [join(repo, ".github/scripts/gate-tier.mjs")], {
    cwd: history.dir,
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: eventName,
      GITHUB_EVENT_PATH: event,
      GITHUB_OUTPUT: output,
    },
  });
  assert.equal(out.status, 0, out.stderr);
  return Object.fromEntries(
    readFileSync(output, "utf8")
      .trim()
      .split("\n")
      .map((l) => l.split(/=(.*)/s).slice(0, 2)),
  );
}

const pullRequest = (headRef) => ({
  pull_request: {
    head: {
      ref: headRef,
      repo: {
        full_name: "nickderobertis/allowlister-terminal-approval-plugin",
      },
    },
    base: {
      ref: "main",
      repo: {
        full_name: "nickderobertis/allowlister-terminal-approval-plugin",
      },
    },
  },
});

test(
  "event -> router -> gate step -> justfile: the release PR sweeps, every other PR and a push to main run the affected tier",
  { skip: journeySkip },
  () => {
    const run = gateSandbox();
    const gate = gateSteps.at(-1);
    const cases = [
      [
        "release-plz's release pull request",
        "pull_request",
        pullRequest("release-plz-2026-10-07T12-00-00Z"),
        "run-many",
        undefined,
      ],
      [
        "an ordinary pull request",
        "pull_request",
        pullRequest("feature"),
        "affected",
        history.m1,
      ],
      [
        "a push to main",
        "push",
        { before: history.m1 },
        "affected",
        history.m1,
      ],
    ];
    for (const [what, eventName, payload, mode, base] of cases) {
      const { tier, base: routedBase } = route(eventName, payload);
      // The step's env, as Actions expands it from the router's outputs.
      const { status, stderr, calls } = run(gate.run, {
        TIER: tier,
        NX_BASE: routedBase,
      });
      assert.equal(status, 0, `${what}: ${stderr}`);
      assert.equal(calls.length, 1, `${what}: one Nx invocation`);
      const call = parseNx(calls[0]);
      assert.equal(call.mode, mode, `${what} runs nx ${mode}`);
      assert.equal(
        call.base,
        base,
        `${what} keys off ${base ?? "no base (the sweep)"}`,
      );
      assert.deepEqual(
        call.targets,
        GATE_TARGETS,
        `${what} runs every gate target`,
      );
      assert.deepEqual(
        call.filters,
        [],
        `${what} narrows to no subset of projects`,
      );
    }
  },
);

test(
  "a failing sweep on the release PR fails the gate step, and so the required context",
  { skip: journeySkip },
  () => {
    const run = gateSandbox();
    const { tier, base } = route(
      "pull_request",
      pullRequest("release-plz-2026-10-07T12-00-00Z"),
    );
    assert.equal(tier, "all");
    const red = run(gateSteps.at(-1).run, {
      TIER: tier,
      NX_BASE: base,
      GATE_NX_EXIT: "1",
    });
    assert.notEqual(
      red.status,
      0,
      "a red `nx run-many` must fail `just check all`, and with it test (<os>)",
    );
    assert.equal(parseNx(red.calls[0]).mode, "run-many");
    // A mistyped tier aborts before Nx runs rather than buying a weaker tier.
    const typo = run('just check "$TIER"', { TIER: "al" });
    assert.equal(typo.status, 2);
    assert.match(typo.stderr, /unknown tier 'al'/);
    assert.deepEqual(typo.calls, []);
  },
);

test(
  "publish.yml re-gates the release as the full sweep over every project",
  { skip: journeySkip },
  () => {
    const run = gateSandbox();
    const gates = workflows["publish.yml"].jobs.test.steps
      .map((s) => s.run)
      .filter((r) => /\bjust\b/.test(r ?? ""));
    assert.deepEqual(gates, ["just bootstrap", "just check all"]);
    const { status, stderr, calls } = run(gates[1]);
    assert.equal(status, 0, stderr);
    const sweep = parseNx(calls[0]);
    assert.deepEqual(
      [sweep.mode, sweep.targets, sweep.filters],
      ["run-many", GATE_TARGETS, []],
    );
    for (const needs of [
      workflows["publish.yml"].jobs["build-binary"].needs,
      workflows["publish.yml"].jobs["crates-publish"].needs,
    ]) {
      assert.ok(
        [needs].flat().includes("test"),
        "the artifacts publish only after the gate",
      );
    }
  },
);

test(
  "the pool-maintenance budget runs after the gate on the release PR's sweep, and on no other event",
  { skip: journeySkip },
  () => {
    const job = workflows["ci.yml"].jobs["pool-maintenance-budget"];
    assert.equal(job.needs, "test", "after every gate leg");
    assert.ok(!contexts("pool-maintenance-budget", job).some((c) => c in CONTRACT));
    const router = job.steps.find((s) => s.id === "tier");
    assert.equal(router?.run, "node .github/scripts/gate-tier.mjs");
    const budget = job.steps.find((s) => s.run === "just pool-maintenance-budget");
    assert.ok(budget, "the job runs the pool-maintenance budget recipe");
    // Every step after the router, the budget included, runs only on the sweep;
    // the report's upload (held by the budget-results test below) runs always.
    for (const step of job.steps
      .slice(job.steps.indexOf(router) + 1)
      .filter((s) => !s.uses?.startsWith("actions/upload-artifact@")))
      assert.equal(step.if, "steps.tier.outputs.tier == 'all'", step.name ?? step.uses);
    const tiers = {
      "release-plz's release pull request": route("pull_request", pullRequest("release-plz-2026-10-07T12-00-00Z")).tier,
      "an ordinary pull request": route("pull_request", pullRequest("feature")).tier,
      "a push to main": route("push", { before: history.m1 }).tier,
    };
    assert.deepEqual(tiers, {
      "release-plz's release pull request": "all",
      "an ordinary pull request": "affected",
      "a push to main": "affected",
    });
    // The recipe runs exactly the project's budget check, and nothing else.
    const run = gateSandbox();
    const { status, stderr, calls } = run(budget.run);
    assert.equal(status, 0, stderr);
    assert.deepEqual(calls, ["run pool-maintenance:budgets-host --output-style=static"]);
    assert.ok(!GATE_TARGETS.includes("budgets-host"), "the gate recipe never names the budget's target");
    for (const [file, id, other] of contractJobs)
      assert.ok(
        !other.steps.some((s) => /pool-maintenance/.test(s.run ?? "")),
        `${file}:${id} must not run the pool-maintenance budget`,
      );
  },
);

test("notignored is its own workflow and job, reports no contract context, and skips forks", () => {
  const wf = workflows["notignored.yml"];
  assert.ok("pull_request" in wf.on);
  assert.deepEqual(wf.permissions, {
    contents: "read",
    "pull-requests": "write",
  });
  const [[id, job], ...rest] = Object.entries(wf.jobs);
  assert.equal(rest.length, 0);
  assert.ok(!contexts(id, job).some((c) => c in CONTRACT));
  assert.equal(
    job.if,
    "github.event.pull_request.head.repo.full_name == github.repository",
  );
  assert.ok(job.steps.some((s) => s.uses === "nickderobertis/notignored@v0"));
  for (const [file, jobId, other] of allJobs) {
    assert.ok(
      ![other.needs ?? []].flat().includes(id) || file === "notignored.yml",
      `${file}:${jobId} must not need notignored`,
    );
  }
});

// ---------------------------------------------------------------------------
// Budget results: .github/budget-results.json lists every budget in this
// repository's budgets files, with the Nx target that measures it and saves its
// report, the just recipe that runs that target, and the job that runs the
// recipe and uploads the report as budget-check-results-<job> — or the reason
// CI does not measure it. `budgetWiringProblems` holds that list to the real
// budgets files, project.json targets, justfile and workflows; the planted cases
// below each break one link and prove the check names it.

const COLLECTOR_ACTION = "nickderobertis/onebudgetspec-github-action@v1";
const COLLECTOR_PERMISSIONS = {
  contents: "read",
  actions: "read",
  "pull-requests": "write",
};
const FIXTURE_DIRS = new Set([
  "fixture",
  "fixtures",
  "__fixtures__",
  "testdata",
  "conformance",
]);

function budgetState() {
  const tracked = (pattern) =>
    execFileSync("git", ["ls-files", "--", pattern, `**/${pattern}`], {
      cwd: repo,
      encoding: "utf8",
    })
      .split("\n")
      .filter(Boolean);
  const budgets = Object.fromEntries(
    tracked("budgets.yaml")
      .filter((f) => !f.split("/").some((part) => FIXTURE_DIRS.has(part)))
      .map((f) => [f, parse(readFileSync(join(repo, f), "utf8"))]),
  );
  const projects = Object.fromEntries(
    tracked("project.json").map((f) => {
      const project = JSON.parse(readFileSync(join(repo, f), "utf8"));
      return [project.name, project];
    }),
  );
  return {
    list: JSON.parse(readFileSync(join(repo, ".github/budget-results.json"), "utf8")),
    budgets,
    projects,
    targetDefaults: JSON.parse(readFileSync(join(repo, "nx.json"), "utf8")).targetDefaults ?? {},
    justfile: readFileSync(join(repo, "justfile"), "utf8"),
    workflows: structuredClone(workflows),
  };
}

/** Evaluate a step or job `if` as GitHub would after an earlier step failed. */
function runsAfterFailure(condition, context) {
  const functions = new Map(
    Object.entries({ always: true, success: false, failure: true, cancelled: false }).map(
      ([name, value]) => [
        name,
        { name, minArgs: 0, maxArgs: 0, call: () => new data.BooleanData(value) },
      ],
    ),
  );
  // GitHub adds `success() &&` to a condition that calls no status function.
  const bare = (condition ?? "").replace(/^\$\{\{\s*|\s*\}\}$/g, "");
  const text = /\b(always|success|failure|cancelled)\(/.test(bare)
    ? bare
    : bare ? `success() && (${bare})` : "success()";
  const ast = new Parser(new Lexer(text).lex().tokens, Object.keys(context), [
    ...functions.values(),
  ]).parse();
  return truthy(new Evaluator(ast, toData(context), functions).evaluate());
}
function toData(value) {
  if (value === null || value === undefined) return new data.Null();
  if (typeof value === "boolean") return new data.BooleanData(value);
  if (typeof value === "string") return new data.StringData(value);
  return new data.Dictionary(
    ...Object.entries(value).map(([key, v]) => ({ key, value: toData(v) })),
  );
}
const globMatches = (glob, name) =>
  new RegExp(`^${glob.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(name);

/** The body of a just recipe: its header line and indented lines. */
function recipeText(justfile, recipe) {
  const lines = justfile.split("\n");
  const start = lines.findIndex((l) => new RegExp(`^${recipe}( [^:]*)?:`).test(l));
  if (start < 0) return null;
  const body = [lines[start]];
  for (const line of lines.slice(start + 1)) {
    if (line !== "" && !/^\s/.test(line)) break;
    body.push(line);
  }
  return body.join("\n");
}
function recipeRunsTarget(text, project, target) {
  if (text.includes(`${project}:${target}`)) return true;
  const many = text.match(/-t ([^"]*)"/);
  return !!many && many[1].split(/\s+/).includes(target);
}

/** The collect-only job `id` in `wf`, held to its shape; returns problems. */
function collectorProblems(where, job, state, measuringJobs, uploads) {
  const problems = [];
  if (!job) return [`${where}: no budget-results job`];
  if (JSON.stringify(job.permissions) !== JSON.stringify(COLLECTOR_PERMISSIONS))
    problems.push(`${where}: permissions must be exactly contents: read, actions: read, pull-requests: write`);
  if (job.steps.some((s) => s.run !== undefined))
    problems.push(`${where}: a collect-only job runs no command of its own`);
  const action = job.steps.find((s) => s.uses === COLLECTOR_ACTION);
  if (!action) return [...problems, `${where}: does not use ${COLLECTOR_ACTION}`];
  if (action.with?.["collect-only"] !== true && action.with?.["collect-only"] !== "true")
    problems.push(`${where}: is not collect-only`);
  const files = String(action.with?.["budget-files"] ?? "").split(/[,\n]/).map((f) => f.trim()).filter(Boolean);
  if (JSON.stringify(files.sort()) !== JSON.stringify(Object.keys(state.budgets).sort()))
    problems.push(`${where}: budget-files must name every budgets file (${Object.keys(state.budgets).join(", ")})`);
  const pattern = action.with?.["saved-results-artifacts"] ?? "";
  for (const upload of uploads)
    if (!globMatches(pattern, upload))
      problems.push(`${where}: saved-results-artifacts '${pattern}' does not read upload ${upload}`);
  if (job.concurrency?.["cancel-in-progress"] !== false)
    problems.push(`${where}: its concurrency must not cancel a run in progress`);
  return problems;
}

function budgetWiringProblems(state) {
  const problems = [];
  const listed = state.list.files ?? {};
  // Every budgets file and budget is listed, and nothing else.
  for (const file of Object.keys(state.budgets))
    if (!(file in listed)) problems.push(`budgets file ${file} is missing from the list`);
  for (const file of Object.keys(listed))
    if (!(file in state.budgets)) problems.push(`the list names ${file}, which is no budgets file`);
  const measured = [];
  for (const [file, spec] of Object.entries(state.budgets)) {
    const entries = listed[file] ?? {};
    const ids = (spec.budgets ?? []).map((b) => b.id);
    for (const id of ids)
      if (file in listed && !(id in entries)) problems.push(`budget ${id} (${file}) is missing from the list`);
    for (const id of Object.keys(entries))
      if (!ids.includes(id)) problems.push(`the list names ${id}, which ${file} does not hold`);
    for (const [id, entry] of Object.entries(entries)) {
      if ("notMeasured" in entry) {
        if (typeof entry.notMeasured !== "string" || entry.notMeasured.trim() === "" || Object.keys(entry).length !== 1)
          problems.push(`${id}: a budget CI does not measure carries its reason alone`);
      } else if (["target", "recipe", "report", "job"].every((k) => typeof entry[k] === "string")) {
        measured.push({ file, id, ...entry });
      } else {
        problems.push(`${id}: needs target, recipe, report and job, or notMeasured with a reason`);
      }
    }
  }
  const uploads = new Set();
  for (const m of measured) {
    // The target measures this budgets file and saves the listed report.
    const [project, target] = m.target.split(":");
    const def = state.projects[project]?.targets?.[target];
    if (!def) {
      problems.push(`${m.id}: no Nx target ${m.target}`);
      continue;
    }
    const command = def.options?.command ?? "";
    if (!command.includes(`check ${m.file}`))
      problems.push(`${m.id}: ${m.target} does not check ${m.file}`);
    if (!command.includes(`--save-results ${m.report}`))
      problems.push(`${m.id}: ${m.target} no longer saves its report to ${m.report}`);
    const cached = def.cache ?? state.targetDefaults[target]?.cache ?? false;
    if (cached && !(def.outputs ?? []).includes(`{workspaceRoot}/${m.report}`))
      problems.push(`${m.id}: ${m.target} is cached but its outputs do not name ${m.report}`);
    // The recipe runs the target.
    const text = recipeText(state.justfile, m.recipe);
    if (!text || !recipeRunsTarget(text, project, target))
      problems.push(`${m.id}: just ${m.recipe} does not run ${m.target}`);
    // The job runs the recipe, then uploads the report whatever it ended with.
    const job = state.workflows["ci.yml"].jobs[m.job];
    if (!job) {
      problems.push(`${m.id}: no ci.yml job ${m.job}`);
      continue;
    }
    const runIndex = job.steps.findIndex((s) => new RegExp(`(^|\\n|&& )just ${m.recipe}( |$|\\n)`).test(s.run ?? ""));
    if (runIndex < 0) problems.push(`${m.id}: job ${m.job} does not run just ${m.recipe}`);
    const name = `budget-check-results-${m.job}`;
    uploads.add(name);
    const upload = job.steps.findIndex((s, i) => i > runIndex && s.uses?.startsWith("actions/upload-artifact@") && s.with?.name === name);
    if (upload < 0) {
      problems.push(`${m.id}: job ${m.job} does not upload ${name} after measuring`);
      continue;
    }
    const step = job.steps[upload];
    const dir = String(step.with.path).replace(/\/$/, "");
    if (m.report !== dir && !m.report.startsWith(`${dir}/`))
      problems.push(`${m.id}: ${name} does not upload ${m.report}`);
    // Linux x86_64 is the leg whose report the history takes.
    const os = job.strategy?.matrix?.os ? "ubuntu-latest" : undefined;
    const context = {
      matrix: os ? { os } : {},
      github: { event_name: "pull_request" },
      steps: { tier: { outputs: { tier: "all" } } },
    };
    if (os && !job.strategy.matrix.os.includes(os))
      problems.push(`${m.id}: job ${m.job} has no Linux x86_64 leg`);
    if (!runsAfterFailure(step.if, context))
      problems.push(`${m.id}: ${name} is skipped after a failed check`);
  }
  // The pull request collector: after every measuring job, whatever it ended with.
  const jobs = [...new Set(measured.map((m) => m.job))];
  const ci = state.workflows["ci.yml"];
  const collector = ci.jobs["budget-results"];
  problems.push(...collectorProblems("ci.yml budget-results", collector, state, jobs, uploads));
  if (collector) {
    for (const j of jobs)
      if (![collector.needs ?? []].flat().includes(j))
        problems.push(`ci.yml budget-results does not run after ${j}`);
    if (!runsAfterFailure(collector.if, { github: { event_name: "pull_request" } }))
      problems.push("ci.yml budget-results is skipped on a pull request whose measuring job failed");
  }
  if (ci.on?.pull_request !== null)
    problems.push("ci.yml must run on every pull request, unfiltered");
  // The push collector: its own workflow, one concurrency group per push commit.
  const pushers = Object.entries(state.workflows).filter(
    ([f, wf]) => f !== "ci.yml" && wf.jobs?.["budget-results"],
  );
  if (pushers.length !== 1) {
    problems.push("exactly one workflow besides ci.yml collects pushes to main");
  } else {
    const [file, wf] = pushers[0];
    const job = wf.jobs["budget-results"];
    if (JSON.stringify(wf.on) !== JSON.stringify({ push: { branches: ["main"] } }))
      problems.push(`${file}: runs on push to main alone`);
    if (Object.keys(wf.jobs).length !== 1 || job.needs !== undefined)
      problems.push(`${file}: budget-results runs alone, needing no other job`);
    problems.push(...collectorProblems(`${file} budget-results`, job, state, jobs, uploads));
    const push = (sha) => ({
      github: { sha, ref: "refs/heads/main", event_name: "push", workflow: wf.name, event: {} },
    });
    for (const [level, concurrency] of [["workflow", wf.concurrency], ["job", job.concurrency]]) {
      if (!concurrency?.group || concurrency["cancel-in-progress"] !== false) {
        problems.push(`${file}: the ${level} needs a concurrency group that cancels nothing`);
        continue;
      }
      const [a, b] = ["a".repeat(40), "b".repeat(40)].map((sha) => interpolate(concurrency.group, push(sha)));
      if (a === b) problems.push(`${file}: two pushes share the ${level} concurrency group '${a}'`);
    }
  }
  // No required check waits for it.
  for (const [file, wf] of Object.entries(state.workflows))
    for (const [id, job] of Object.entries(wf.jobs ?? {})) {
      if (id === "budget-results" && contexts(id, job).some((c) => c in CONTRACT))
        problems.push(`${file}: budget-results reports a required context`);
      if ([job.needs ?? []].flat().includes("budget-results"))
        problems.push(`${file}:${id} waits for budget-results`);
    }
  return problems;
}

test("every budget's report is saved, uploaded and collected as the list says", () => {
  assert.deepEqual(budgetWiringProblems(budgetState()), []);
});

test("the budget wiring check names each planted break", () => {
  const ciJob = (s, id) => s.workflows["ci.yml"].jobs[id];
  const uploadOf = (job) => job.steps.find((x) => x.uses?.startsWith("actions/upload-artifact@"));
  const pushJob = (s) => s.workflows["budget-history.yml"].jobs["budget-results"];
  const cases = {
    "a budgets file missing from the list": [
      (s) => { s.budgets["tools/budgets.yaml"] = { budgets: [{ id: "planted" }] }; },
      /budgets file tools\/budgets\.yaml is missing from the list/,
    ],
    "a budget missing from the list": [
      (s) => { s.budgets[".github/budgets.yaml"].budgets.push({ id: "planted-budget" }); },
      /budget planted-budget \(\.github\/budgets\.yaml\) is missing from the list/,
    ],
    "an unmeasured budget without its reason": [
      (s) => { s.list.files["pool-maintenance/budgets.yaml"]["allowlister-terminal-approval-plugin-pool-maintenance-seconds"] = { notMeasured: "" }; },
      /carries its reason alone/,
    ],
    "a command that no longer saves its report": [
      (s) => {
        const t = s.projects["pool-maintenance"].targets["budgets-host"].options;
        t.command = t.command.replace(/ --save-results \S+/, "");
      },
      /pool-maintenance:budgets-host no longer saves its report/,
    ],
    "a cached target whose outputs miss the report": [
      (s) => {
        const t = s.projects["github-workflows"].targets.budgets;
        t.cache = true;
        delete t.outputs;
      },
      /github-workflows:budgets is cached but its outputs do not name/,
    ],
    "a missing upload": [
      (s) => { const j = ciJob(s, "pool-maintenance-budget"); j.steps = j.steps.filter((x) => x !== uploadOf(j)); },
      /does not upload budget-check-results-pool-maintenance-budget/,
    ],
    "an upload skipped after a failure": [
      (s) => { uploadOf(ciJob(s, "test")).if = "matrix.os == 'ubuntu-latest'"; },
      /budget-check-results-test is skipped after a failed check/,
    ],
    "a collector that waits only on a green run": [
      (s) => { ciJob(s, "budget-results").if = "github.event_name == 'pull_request'"; },
      /skipped on a pull request whose measuring job failed/,
    ],
    "a collector that misses a measuring job": [
      (s) => { ciJob(s, "budget-results").needs = ["test"]; },
      /does not run after pool-maintenance-budget/,
    ],
    "a collector with a wider grant": [
      (s) => { ciJob(s, "budget-results").permissions.contents = "write"; },
      /permissions must be exactly/,
    ],
    "a collector that runs budgets": [
      (s) => { s.workflows["ci.yml"].jobs["budget-results"].steps.find((x) => x.uses === COLLECTOR_ACTION).with["collect-only"] = false; },
      /ci\.yml budget-results: is not collect-only/,
    ],
    "a collector on a branch of the action": [
      (s) => { ciJob(s, "budget-results").steps.find((x) => x.uses === COLLECTOR_ACTION).uses = "nickderobertis/onebudgetspec-github-action@main"; },
      /ci\.yml budget-results: does not use nickderobertis\/onebudgetspec-github-action@v1$/,
    ],
    "a collector that does not read an upload": [
      (s) => { pushJob(s).steps.find((x) => x.uses === COLLECTOR_ACTION).with["saved-results-artifacts"] = "budget-check-results-test"; },
      /does not read upload budget-check-results-pool-maintenance-budget/,
    ],
    "two pushes sharing a workflow group": [
      (s) => { s.workflows["budget-history.yml"].concurrency.group = "budget-history-${{ github.ref }}"; },
      /two pushes share the workflow concurrency group/,
    ],
    "two pushes sharing a job group": [
      (s) => { pushJob(s).concurrency.group = "budget-results"; },
      /two pushes share the job concurrency group/,
    ],
    "a required check waiting for the collector": [
      (s) => { ciJob(s, "install-smoke").needs = ["budget-results"]; },
      /ci\.yml:install-smoke waits for budget-results/,
    ],
  };
  for (const [name, [plant, expected]] of Object.entries(cases)) {
    const state = budgetState();
    plant(state);
    const problems = budgetWiringProblems(state);
    assert.ok(problems.some((p) => expected.test(p)), `${name}: expected ${expected}, got ${JSON.stringify(problems)}`);
  }
});
