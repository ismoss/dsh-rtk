# dsh-rtk 0.2 安全策略升级设计

- 日期：2026-12-28
- 状态：已确认并实现（0.2.0，分支 `upgrade/v0.2`；本文已同步转义/展开边界与回退修复）
- 对象：`@local/dsh-rtk`，当前基线 0.1.0（Git `main` 9786d82）
- 依据：`/Users/shibi/Documents/cursor-test/rtk-test/RTK-v2-评估报告.md`、`v2/results/analysis/summary.md`、`v2/results/command_bench/summary.json`

## 1. 为什么升级

V2 实测说明三件事：

1. 插件在真实 DSH shell 路径会触发，但只覆盖白名单内的一部分 bash 命令。
2. 命令级 9 个可触发用例的 63.52% 总节省中，99.17% 来自单个大 `grep`；去掉它后其余 8 例仅 1.71%，逐例中位数 0%，9/9 变慢。
3. 大 `grep` 的 90.91% 节省伴随隐藏 229 条匹配、关键事实 2/5；`git log` 在会话中被截断并诱发额外补读。

因此升级目标不是继续扩大“能改写多少命令”，而是：

> **只改写有明确收益、且可证明安全或可自动恢复的命令；无效或低价值改写直接不碰。**

## 2. 目标 / 非目标

**目标**

- P0：`grep` 不再静默丢失结果；若 RTK 截断，自动用 `rtk recall --full` 恢复完整输出。`rg` 不在默认范围内，本轮不为其新增自动保护。
- P1：跳过已知零收益/负收益的简单命令形态，不再执行无效改写。
- P2：白名单细化为“命令 + 子命令 + 参数形态”，默认只保留有实测或明确安全依据的组合。
- P3：受控支持 `pytest`、`npm test`、`npm run test`；未知/截断输出走同一恢复/保护链路。
- P4：补充可重复单元测试、回归用例与升级后验证记录；文档明确未来 A/B 需要每场景多次、交叉顺序并记录工具调用。

**非目标**

- 不改 RTK 本体，不改白名单之外的权限/沙箱模型，不引入网络调用。
- 不自动改写多行脚本/持久终端；不追求“所有 git 命令都走 RTK”。
- 本轮不顺带实现真正的模型级多轮 A/B 自动化；P4 先交付回归测试、验证记录与可复用的评测协议。

## 3. 关键方案选择

### P0：grep 截断保护

考虑过三种做法：

1. **直接把 grep 从默认自动改写中删除。** 最简单、最安全，但会丢掉唯一被证明可能有大幅收益的能力，等于退回普通 grep。
2. **运行时比较原命令和 RTK 输出，选更短者。** 看似无损，但需要重复执行命令；对非幂等命令危险，也会增加明显耗时。
3. **安全改写 + 截断后自动恢复（采用）。** 仅对单条简单 `grep` 命令使用 RTK 保护；注入 RTK 专用 `--max-len`/`--max` 以防单行被截短；检测输出中的 `rtk recall <hash>` 提示，自动以 `rtk recall <hash> --full` 取回完整原文并替换返回给模型的内容。复合命令若包含受保护的 grep/test 段，则整条不改写，避免无法安全恢复。

第 3 种保留潜在的压缩收益，并把“隐藏行/省略行”转成可验证的完整输出；代价是多一次本地 `rtk recall` 查询，且发生截断时 token 收益会消失。

### P1/P2：白名单与跳过规则

与其在三处写死“不可改写”，采用统一的选择器模型：

- `commands` 由“顶层工具名”升级为“命令选择器”（空格分隔 token；兼容旧的 `"git"` 这种粗粒度写法）。
- 新增 `skip` 选择器，优先级高于 `commands`。
- 默认配置面向安全：只放少数高价值形态；用户仍可显式把 `git`、`docker` 等加入 `commands`，但默认仍会被 `skip` 中已知的低价值形态挡住（可显式设 `skip: []` 解除）。

默认 `commands`（收紧，不是扩大）：

```text
grep
git diff
pytest
npm test
npm run test
```

默认 `skip`：

```text
git status
git log
git show
git diff --stat
diff
```

说明：

- `git -C path diff` 等带 git 全局选项的写法按规范子命令匹配，仍能命中 `git diff`。
- `git diff --stat`（包括 `--cached --stat` 等参数顺序）优先命中 skip，不再改写；这直接来自 V2 的 0% 证据。
- `git status`、`git log`、`git show`、`diff` 是从旧默认白名单中移除的已知零/负收益或曾出现截断的形态；用户显式扩大 `commands` 时它们仍会被默认 skip 挡住，除非覆盖 `skip`。
- `rg` 不在默认 `commands` 中；若用户手动加回，它没有 P0 恢复保护，风险由用户显式承担（README 会说明）。
- 默认不再自动改写 `git commit`、`docker`、`curl`、`pnpm` 等未在 V2 中证明净收益的命令；需要时通过配置 opt-in。`git diff` 保留，因为 V2 中它是唯一有正节省（+11.11%）且关键事实全保留的普通命令。
- 白名单/跳过规则匹配流程：每个被 RTK 改写的段提取出“工具 + 规范子命令 + 参数 token”；`skip` 命中即拒绝整条改写；`commands` 至少命中一条且所有被改写段都被允许才接受。带环境变量前缀的 `VAR=x rtk ...` 也纳入检查，关闭原来只匹配段首 `rtk` 的绕过口。

### P3：测试命令

- `pytest` 通过 RTK 自带改写提案进入允许集；受 P0 同款 recall 恢复保护（不注入 grep 专用 flags）。
- `npm run test` 由 RTK 提案覆盖；`npm test` 目前没有 RTK 改写提案，由插件生成等价的纯前缀改写 `rtk npm test`（只对简单命令、仅限 `npm test`/`npm run test` 形态）。
- `pytest` 或 npm 测试输出若出现 `rtk recall` 提示，自动恢复完整结果；pytest 自身打印的 “Full output truncated” 不属于 RTK 隐藏内容，不在此承诺范围。
- 不默认放开 `pnpm`/`vitest` 等未测形态；用户可在 `commands` 中逐项 opt-in，并继续受保护/跳过规则约束。

## 4. 详细行为

### 4.1 配置（全部向后兼容，新增可选字段）

```yaml
enabled: true
rtk: /opt/homebrew/bin/rtk
commands: [grep, "git diff", pytest, "npm test", "npm run test"]
skip: ["git status", "git log", "git show", "git diff --stat", diff]
timeoutMs: 2500
log: true
debug: false
```

- `commands`：选择器字符串数组；空/缺省使用新默认；显式传入则替换默认（旧配置中的 `git` 等仍有效）。
- `skip`：选择器字符串数组；缺省使用上表；显式 `[]` 关闭跳过；显式数组替换默认。
- `enabled`、`rtk`、`timeoutMs`、`log`、`debug` 不变。
- `~/.dsh/rtk/off` 与 `DSH_RTK=off` 旁路不变。

### 4.2 改写决策

对每条通过 `ctx.shell.execute` 的命令：

0. 定义**简单命令**：按转义感知的 shell 扫描（单引号内全字面；双引号内反斜杠仅转义 `$`、反引号、`"`、`\` 与换行；单引号外反斜杠转义下一字符）切分后，任意位置无换行、`$()`、反引号；引号闭合；且不含未加引号且未被反斜杠转义的 `&&`、`||`、`|`、`;`、`&`、`<`、`>`、`(`、`)`。被反斜杠转义或引号包住的运算符是参数内容（如 `grep -n a\|b file` 仍是简单命令）；未转义且不在引号内的 ANSI-C/本地化引号 `$'...'`/`$"..."`、参数/算术/命令展开 `${...}`、`$[...]`、`$((...))`、`$(...)`、未引用的子 shell/分组括号 `(`/`)`、进程替换 `<(...)`/`>(...)`、以及未引用的 `[[`/`]]` 条件表达式 token 不在扫描器建模范围内，出现即视为非简单命令并保守拒绝，不猜测其分组；普通 `$VAR` 与引号内/转义后的 `${...}`、`$[...]`、括号仍可作为参数。任何不满足者视为复合/复杂命令。命令若由 `rtk` 自动改写且包含受保护的 `grep`/pytest/npm-test 段，则**整条拒绝改写**，原样执行，避免无法安全恢复。
1. 保持原有形状限制（单行、非空、长度、不含 `$()`/反引号、不以 `rtk` 开头等）。
2. 调 `rtk rewrite -- <原命令>`；若没有可用提案：
   - `npm test` / `npm run test` 简单命令按 P3 手动生成 `rtk npm test` / `rtk npm run test`（仍做前缀校验与规则匹配）。
   - 其余原样执行。
3. 对提案做 **严格前缀/参数不变量检查**：按同一转义感知 token 化切分命令段与操作符；每个段只能原样或在命令位置单次插入 `rtk`/`rtk.exe`，不能增删改参数、引号/转义内容或分隔符。参数位置新增/重复的 `rtk`/`rtk.exe`、双重 `rtk` 前缀拒绝；原文已有的合法 `rtk` 文本/参数（如 `git log --grep rtk`、`grep -n a\|rtk file`）必须原样保留。原命令或候选含未转义且不在引号内的未建模语法（`$'...'`/`$"..."`、`${...}`、`$[...]`、`$((...))`、`$(...)`、未引用括号/子 shell/进程替换、`[[`/`]]` 等）时直接拒绝（不做纯前缀插入或注入，也不猜测分组）。唯一例外是 P0 明确允许、紧跟 `rtk grep` 的 `--max-len 100000 --max 100000` 精确注入。
4. 对每个含 `rtk` 的段做规范化子命令/参数检查；`skip` 优先；任何受保护段处在非简单命令中则整条拒绝。
5. 通过则执行改写命令；否则原命令。失败/超时/解析异常仍一律回退原命令。

### 4.3 安全恢复（P0/P3）

受保护命令（guarded）：单条简单 `grep`（无既有 `--max`/`--max-len` 时）、`pytest`、`npm test`、`npm run test`。`rg` 不默认启用，也没有该保护。

- `grep`：在 `rtk grep` 后注入 `--max-len 100000 --max 100000`，避免 RTK 按 80/25 等默认值静默缩短行或提前截断。**若用户原命令已带 `--max` 或 `--max-len`，明确规则是：不注入、不自动恢复、不替换输出**，完全尊重用户显式指定的上限。（这里的 `--max`/`--max-len` 指 RTK 自己的扩展选项。）
- 执行后对 stdout 匹配 `rtk recall <hash>`；对每个 hash 调 `rtk recall <hash> --full`（在命令原 workdir，带超时）。恢复成功则把返回给模型的 stdout.text 替换为恢复后的完整文本；stderr 与其他结果字段保持不变。
- 对输出流同时处理 `ShellExecution.result()` 和 DSH jobs 使用的 `observed` 流：受保护命令在进程结束前不交付 stdout，确保能先判断是否需要恢复/回退，不让模型先读到截断版本；受保护 grep 的 `observed.stderr` 也等判定完成后再交付，避免先送出 RTK stderr 再送出重跑 stderr。`done` 等待 recall 与 grep 回退判定完成。
- 恢复失败时：不抛出异常。对受保护 grep（覆盖 `result()` 与 `observed`/jobs 两条读取路径），guard 在生命周期内、`done` 完成前最多重跑一次原 grep 命令（不带 rtk，只读、无重定向、无执行型参数；grep 没有 rg 的 `--pre` 类参数），并等待该次结果。回退成功时 `result()` 与 `observed` 的 stdout/stderr 都取该次重跑结果（内容一致，允许按字节偏移读取），`status`/`exitCode`/`signal`（及可用 `sandbox`）也随重跑结果，最终退出码是重跑退出码；回退失败则 `result()`/`observed` 保留原 RTK 输出、stderr 与退出码/状态，且不阻止 `done` 完成。无论读取顺序如何同一句柄只重跑一次。pytest/npm-test 不做自动重跑（避免重复副作用），recall 失败时保留原 RTK 输出与退出码。失败事件写入 `guards.jsonl`（`reason: "recall-failed"`，不区分 grep 回退是否随后成功）；该失败路径在报告中明确标注为残余风险。
- 不恢复用户自己显式运行的 `rtk grep`；只处理插件自动改写的命令，保持 `rtk` 已存在时不二次包装的规则。

### 4.4 日志与可观测性

- 沿用 `~/.dsh/rtk/rewrites.jsonl`：仍记录实际改写 `from`/`to` 与 `cached`。
- 新增同目录 `guards.jsonl`（可选、失败静默）：记录 `{at, from, effective, recovered: true|false, recallHashes, recoveredBytes, reason?}`。不记录命令输出正文。`reason: "recall-failed"` 只表示 recall 失败；对受保护 grep 其后仍可能成功回退到原命令重跑，事件不单独记录回退结果，应以实际 `result()`/`observed` 输出为准。

## 5. P4：测试与评测升级

### 5.1 单元/回归测试（插件仓库）

- 将上游 `test/rewrite.test.mjs` 作为基线引入，并按新默认策略更新预期。
- 新增 `test/policy.test.mjs`：转义感知 token 化（反斜杠/引号规则与转义操作符）、未建模语法保守拒绝（ANSI-C/本地化引号 `$'...'`/`$"..."`、未引用/未转义的 `${...}`/`$[...]`/`$((...))`/`$(...)`、子 shell/括号、进程替换、`[[`/`]]`；普通 `$VAR` 与引号内/转义后的展开、引号内/转义括号仍接受）、严格前缀不变量（额外/重复 `rtk` 与双重前缀拒绝、合法 `rtk` 参数保留）、子命令/参数选择器、skip 优先、`git -C` 规范化、环境变量前缀、复合命令拒改写、`npm test` 手动前缀、默认白名单收紧、旧配置兼容。
- 新增 `test/guard.test.mjs`：通过假 `ShellExecution` 验证 result()/observed 截断检测、recall 恢复替换、grep recall 失败时在 guard 生命周期内对 result()/observed 一致回退（stdout/stderr/退出状态一致、最多重跑一次、回退失败保留原 RTK 输出/退出码）、pytest/npm 不重跑、用户显式 `--max` 不被覆盖。
- `package.json` 增加 `"test": "node test/rewrite.test.mjs && node test/policy.test.mjs && node test/guard.test.mjs"`。

### 5.2 升级后验证（工作区 `rtk-test/upgrade-v3/`）

- 复用 V2 fixture 与 9 个 plugin_admissible 命令，对比升级前后：
  - 默认 policy 实际改写/跳过/恢复的条目；
  - `grep -n INFO logs/build.log` 的最终输出行数/事实保留（应为完整 254 行，事实 5/5）；
  - `git status/log/diff --stat` 不再新增改写；`git diff` 保留改写；
  - `pytest`/`npm test` 只读运行是否改写、是否恢复、事实是否保留；
  - exit code 是否一致。
- 用真实现有 DSH 工具（非 mock）做至少 3 次重复命令级验证；将结果写入 `rtk-test/upgrade-v3/RESULTS.md/json`。
- 在 README 增加“升级评测协议”：每场景每条件重复 ≥3 次、OFF/ON 交替顺序、记录工具选择与 tool output token、不允许只报总量百分比；作为未来 A/B 的固定模板。

## 6. 验收标准

1. `npm test` 全绿；所有原有安全不变量（非白名单、多行、命令替换、已有 rtk、禁用文件）保持；未转义且不在引号内的 `$'...'`/`$"..."`、`${...}`、`$[...]`、`$((...))`、`$(...)`、未引用子 shell/括号/进程替换与 `[[`/`]]` 保守拒绝，不自动改写、不注入/恢复、不生成 `npm test` 手动前缀；普通 `$VAR` 与引号内/转义后的合法展开保持可改写。
2. 默认策略下：`git status`/`git log`/`git show`/`git diff --stat`/`diff` 不被改写；`grep`/`git diff`/`pytest`/`npm test` 按设计运行。
3. 对 `grep -n INFO logs/build.log`（254 个匹配）实跑，最终输出完整保留 254 行与 5/5 关键事实，不出现未恢复的隐藏提示。
4. `pytest`/`npm test` 实跑保留完整失败信息；不出现因 RTK 截断导致的关键事实丢失。
5. `git diff` 的改写输出与升级前一致（11/11 事实），无额外回归。
6. 解析/改写失败不阻塞原命令执行并回退原命令；recall 失败不抛异常，受保护 grep 最多回退一次原命令（result() 与 observed 的 stdout/stderr/退出状态一致；回退成功时退出码取重跑结果，回退失败时保留原 RTK 输出/退出码）；pytest/npm-test 不重跑；任何失败都不阻止 `done` 完成。
7. 插件目录有带说明的 Git 提交；线上加载后 `applied.json` 显示 `enabled=true`，并完成上述 live smoke test；`~/.dsh/rtk/off` 终态不存在。

## 7. 风险与回退

- **选择器匹配复杂度**：规范化 git 全局选项、转义感知 token 化与命令段规则需大量测试；实现保持纯函数，避免误判。
- **恢复层侵入 `ShellExecution`**：需代理 `result()`/`readOutput()`/`observed` 而不破坏后台 job 流；单元测试覆盖，live smoke 再验证。若不可控，降级方案是把受保护命令改成“不自动改写”，但视为未完成 P0，需报告用户。
- **回归风险**：默认白名单收紧会让部分原先被改写的命令不再走 RTK（预期行为）；README 明确列出 opt-in 方式。
- **回退**：线上基线是 `main@9786d82`；升级在 `upgrade/v0.2` 分支。任何失败用 `git -C <plugin> checkout main`（或回滚到基线）并让 HMR 重载；`~/.dsh/rtk/off` 提供即时旁路。

## 8. 确认记录

用户已确认上述默认策略（**默认白名单只保留 grep / git diff / pytest / npm test / npm run test，其余命令改为 opt-in**）以及 P1 的“默认跳过简单低价值形态”方式，并已进入实现。实现与后续修复（转义感知 token 化、前缀校验、grep 生命周期回退）以本文件、`lib/policy.js`、`lib/guard.js` 及测试为准。
