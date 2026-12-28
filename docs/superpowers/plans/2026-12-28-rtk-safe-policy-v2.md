# dsh-rtk 0.2 Safe Policy Upgrade Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (or executing-plans) to implement task-by-task. Steps use checkbox syntax.

**Goal:** Upgrade `@local/dsh-rtk` from coarse, lossy command rewriting to a safe, evidence-backed policy: lossless/recoverable grep, low-value command skipping, fine-grained allowlist, guarded test-command support, and regression/evaluation infrastructure.

**Architecture:** Split pure rewrite policy (`lib/policy.js`) from runtime output recovery (`lib/guard.js`); `lib/index.js` remains the Cordis/DSH integration that consults RTK, applies policy, wraps guarded `ShellExecution` handles, and logs. Default policy is deliberately narrow; users opt in to more commands through `commands`, and can adjust `skip`.

**Tech Stack:** Node ESM, Cordis/DSH shell service, local `rtk 1.4.0`, `node:assert` / `node:child_process`; no new npm dependencies.

**Spec:** [2026-12-28-rtk-safe-policy-v2-design.md](../specs/2026-12-28-rtk-safe-policy-v2-design.md)

## Global Constraints

- Work on branch `upgrade/v0.2` (baseline `main@9786d82`); do not modify DSH profile or global RTK config.
- `~/.dsh/rtk/off` and `DSH_RTK=off` bypass semantics stay.
- Never run `rtk gain --reset`; plug-in must not call network.
- Default `commands`: `grep`, `git diff`, `pytest`, `npm test`, `npm run test`.
- Default `skip`: `git status`, `git log`, `git show`, `git diff --stat`, `diff`.
- P0/P3 protection applies only to simple single commands; complex/redirection/background-safe handling must follow the spec.
- All failure paths preserve original exit code and never block command execution.

## Review Focus

- Quoted shell metacharacters inside arguments (e.g. `grep -E "a|b"`): must not be misclassified as compound, nor allow unsafe rewriting.
- `git -C path diff --cached --stat` and env-prefixed `GIT_OPTIONAL_LOCKS=0 git log`: selector normalization and skip precedence must still catch them.
- Explicit user `--max` / `--max-len`: must never be overridden, removed, or silently auto-recovered.
- Background/observed output + recall failure: must not deadlock, duplicate output, leak wrong offsets, or change exit code.
- Config compatibility: an existing explicit `commands` list (e.g. `["git", "grep"]`) and default missing `skip` must still be accepted sensibly.

---

### Task 1: Policy module and tests

**Files:** create `lib/policy.js`, `test/policy.test.mjs`; modify `test/rewrite.test.mjs` (add upstream baseline cases adapted to new default) and `package.json`

**Interfaces:**
- `DEFAULT_COMMANDS: string[]`, `DEFAULT_SKIP: string[]`
- `tokenize(text: string): string[]` (same token rules as current `tokens`)
- `compileSelectors(values: string[] | Set<string>): string[][]`
- `acceptRewrite(rewritten: string, selectors: string[]|string[][], original?: string, skip?: string[]|string[][]): boolean`
- `manualTestRewrite(original: string): string | undefined`
- `isSimpleCommand(command: string): boolean`
- `normalizeRtkSegment(segment: string): { tool: string, tokens: string[] } | null`
- `stripInjectedGrepFlags(rewritten: string, original: string): string | null` or equivalent helper used by acceptance.

- [ ] Write failing tests for: default allow (`grep`, `git diff`, `pytest`, `npm test`, `npm run test`), default skip (`git status`, `git log`, `git show`, `git diff --stat`, `diff`), `git -C path diff --cached --stat` rejected, `git -C path diff` accepted, env-prefixed `GIT_OPTIONAL_LOCKS=0 git log` rejected, compound containing guarded grep rejected, old explicit `commands: ["git"]` accepted, `skip: []` override, injected grep flags accepted but any other altered token rejected, manual `npm test` prefix.
- [ ] Run `node test/policy.test.mjs` and confirm failing before implementation.
- [ ] Implement `lib/policy.js`; keep exact-token invariant and selector semantics from design §3–4.
- [ ] Run tests; commit `feat(policy): add guarded selective rewrite rules`.

### Task 2: Recovery and guarded ShellExecution wrapper

**Files:** create `lib/guard.js`, `test/guard.test.mjs`.

**Interfaces:**
- `injectGrepSafeFlags(rewritten: string): { command: string, injected: boolean }`
- `extractRecallHashes(text: string): string[]`
- `recoverViaRecall({ rtk, hashes, cwd, timeoutMs, env?, execFileImpl? }): Promise<{ text: Array<{ hash: string, text: string }>, errors: string[] }>`
- `wrapGuardedHandle(handle, options): ShellExecution`
  Options: `{ rtk, timeoutMs, isGrep, onResult?: (event)=>void, recoverImpl?: fn, rerunOriginal?: ()=>Promise<ShellExecution> }`.
  Behavior: `result()` awaits original result; if stdout contains recall hashes, replace `stdout.text` with recall `--full` text; on recovery failure for `isGrep`, call `rerunOriginal()` and return its result; otherwise return original result; never change exit code on recover error. `observed.stdout.readFrom` for guarded commands returns empty while process is running, then serves recovered full text via virtual byte offsets once process completes; stderr and other methods forward unchanged. Must not break `status`, `exitCode`, `done`, `kill`, `observed.stderr`.

- [ ] Write tests with fake ShellExecution/handle: no-hash pass-through; grep hint → replaced stdout; `--max` skip active (handled in policy, test integration); recall rejection leaves exitCode unchanged; isGrep fallback calls rerunOriginal once; background `observed.stdout` returns empty while running then full recovered text using byte offsets; Proxy forwards `status`/`kill`/`done`.
- [ ] Run `node test/guard.test.mjs` → fail before implementation.
- [ ] Implement `lib/guard.js`; no external deps.
- [ ] Run tests; commit `feat(guard): recover RTK-truncated output via recall`.

### Task 3: Integrate policy/guard into plugin and config

**Files:** modify `lib/index.js`; re-export `DEFAULT_COMMANDS`, `DEFAULT_SKIP`, `acceptRewrite`, `tokens` (keep compatibility), `normalizeConfig` (export for tests); update `test/rewrite.test.mjs`; `package.json` version `0.2.0` and `"scripts": {"test":"node test/rewrite.test.mjs && node test/policy.test.mjs && node test/guard.test.mjs"}`.

- [ ] `normalizeConfig`: commands accept selector strings; missing → defaults; skip missing → defaults; explicit empty skip works; existing enabled/rtk/timeoutMs/log/debug preserved.
- [ ] `rewritePlan(command, config, logFile)` returns `{ command, guarded, original, candidate, reason }`; `rewriteCommand` stays string-returning for existing API; cache plans.
- [ ] P3: if RTK gives no usable candidate, `manualTestRewrite` for `npm test`/`npm run test`; accept only after policy check.
- [ ] Integrate guarded handle proxy into `apply`; log rewrites as before and guard recoveries to `~/.dsh/rtk/guards.jsonl` without output content; preserve off bypass before policy, cache, fallback on errors.
- [ ] Tests cover `rewriteCommand` and config normalization; run `npm test`; commit `feat(plugin): integrate safe policy v0.2`.

### Task 4: Docs, locale, evaluation protocol

**Files:** modify `README.md`, `locale/zh.json`, `locale/en.json`; create `docs/EVALUATION.md`.

- [ ] Document new default allowlist/skip, opt-in config examples, grep recovery behavior, explicit `--max` behavior, unsupported/background caveats, `guards.jsonl`.
- [ ] Add P4 evaluation protocol: multiple runs (≥3/condition), alternating OFF/ON order, recorded tool choice/usage, no claiming `rtk gain` as real bill.
- [ ] Update locale descriptions consistent with behavior.
- [ ] Commit `docs: document v0.2 safe policy and evaluation protocol`.

### Task 5: Independent verification and live smoke (P4 evidence)

**Files:** only `rtk-test/upgrade-v3/` (results/report); do not edit plugin implementation.

- [ ] On branch, run full `npm test` in plugin repo.
- [ ] Verify with real `rtk`/fixtures from `rtk-test/v2/fixtures`:
  - policy decisions for `git status --short`, `git log`, `git diff --stat`, `git diff` (no plugin file changes);
  - live DSH shell (after merging/preview or by controlled test harness) `grep -n INFO logs/build.log` yields all 254 lines and 5/5 facts after recovery; record before/after tokens/bytes;
  - `pytest`/`npm test` behavior and fact preservation; `npm test` literal is manually prefixed and accepted;
  - exit codes preserved, off/on bypass still works.
- [ ] Write `upgrade-v3/RESULTS.md` + JSON evidence and repeatable commands; report any failure without hiding.

### Task 6: Independent code review & merge gate

- [ ] Fresh reviewer reads design + full branch diff + test results; checks interfaces, selector bypasses, handle proxy/offset safety, config compat, and no profile/global changes.
- [ ] If findings, implementer fixes and verification reruns; reviewer signs off.
- [ ] Root merges to `main` only after unit + verification + review pass; live post-merge smoke confirms HMR load / new behavior; rollback target is `main@9786d82`.
