# dsh-rtk 0.2 升级评测与验证协议（P4）

本文件规定升级后如何复测 dsh-rtk 的收益、损失与恢复完整性，也可作为以后调整
策略时的固定模板。目标是让结论**可复算、可对照、不会把单次大输出或固定系统
提示当成普遍收益**。

> 0.3 注：受保护 grep 成功 recall 后，模型可见输出默认改为“结构化折叠摘要 +
   recall 句柄”（`lib/fold.js`，见 README P0 第 4 步）；`pytest` / `npm test`
   仍交付完整全文。下文保留 0.2 的协议原文，第 5.3 节第 1 条已按 0.3 更新；
   0.3 追加的验收指标见文末“0.3 grep 折叠验收补充”。

## 1. 为什么重做评测：V2 的局限

2026-12 的 V2 评测（8 个真实场景 + 命令级基准）已经说明：旧版默认白名单过宽，
真实会话中的触发依赖模型是否选择 `bash`，且命令级总节省高度集中在单个大
`grep` 上。但 V2 作为决策证据仍有以下局限，本协议逐项补上：

1. 每个场景、每个条件只跑 1 次，无法区分模型随机性和插件效果。
2. 所有 OFF run 先跑完再跑所有 ON run；时间、缓存、模型状态没有交叉平衡。
3. 只报全 session token；巨大的固定系统提示占大头，看不到工具结果相关的增量。
4. 没有稳定记录每次 run 的工具选择、bash 命令参数、实际替换命令与恢复结果。
5. 单条超大 grep 的总节省容易掩盖一般情况；需要逐场景、逐命令类型和分位数。
6. `rtk gain` 是 rtk 的估算，不是 DSH 模型账单；不能当作真实计费或收益证明。

0.2 的默认策略、grep 自动恢复和测试命令保护，必须在同一模型、同一提示、同一
夹具下重新比较 ON/OFF，并且**同时报告 token、正确性、完整性与时间**。

## 2. 冻结实验材料

开跑前把以下内容写入 `manifest.json` 并固定，不要在 run 之间修改：

- 插件版本与提交：`@local/dsh-rtk` 的实际版本（当前 0.3.0）、
  `git rev-parse HEAD` 和短 hash。
- DSH 版本、Cordis 版本、`rtk --version` 与完整路径（本机为
  `/opt/homebrew/bin/rtk` 1.4.0）。
- 模型 provider/model id、reasoning effort、系统提示、可用工具集合与每项配置。
- 场景清单（完整 user prompt 原文、id、类别、expected_facts）和 prompt 原文的
  SHA-256；同一场景在 ON/OFF 使用逐字相同的 prompt。
- 夹具的提交/快照、初始 `git status --porcelain` 的哈希、初始 `git diff` 哈希；
  需要预置的未提交修改和日志必须在测试前生成并只读使用。
- 分词器名称/版本与离线缓存（例如 `tiktoken` 的 `cl100k_base` 或
  `o200k_base`）；统计口径一旦选定不再切换。
- OFF 的 `~/.dsh/rtk/off` 控制方式、ON 时该文件不存在的检查方法、清理负责人。
- 预定的主要指标、计划重复次数、排除规则。**排除只允许基础设施事故**
  （DSH 崩溃、模型服务不可用、机器断电等），且必须连同原始记录保留并说明；
  不因“结果不理想”或“模型没有用 bash”而删除 run。

依赖不同插件状态时，先确认 `~/.dsh/rtk/off` 当前状态并记录；ON 条件必须
确认该文件不存在，且插件确实已加载（`applied.json` 的配置符合预期）。OFF
条件创建带本轮标记内容的 `~/.dsh/rtk/off` 文件（插件只看文件是否存在，内容
用于核对归属），每个 OFF 块结束立即删除并复查；ON 块开跑前再次确认它不存在。`applied.json` 在整轮实验前后的哈希应保持不变；若 DSH
热重载导致它更新，记录并避免与 run 混在一起。

## 3. 运行设计

### 3.1 次数与隔离

- 每个场景、每个条件 **至少 3 次，建议 5 次**（预算允许更多）。报告实际完成的
  `n`；若未达到 3 次，只能作为探索性结果，不写成一般结论。
- 每个 run 使用**全新隔离的官方 subagent/会话**，不共享前一次对话；worker 的
  系统提示、工具集合、模型与提示模板一致，模板中只替换场景文本。不要向 worker
  提到 RTK、ON/OFF 或实验假设。
- 场景清单与 expected_facts 在开跑前定稿；不要根据 ON 的结果临时改场景或改
  事实答案。可同时保留原始场景集和后续补充集，分开报告。

### 3.2 顺序与条件切换

采用配对/平衡顺序，避免“先 OFF 后 ON”的系统性偏差。例如重复编号
`r = 1..5`：

- 奇数 `r`：先跑完本重复的 OFF 块（全部场景），再跑完 ON 块；
- 偶数 `r`：先跑完本重复的 ON 块，再跑完 OFF 块。

同一时刻只允许一种条件生效，**OFF 与 ON 不得并发、不得交叉**。同一条件下的
run 可以并行，但如果它们共享 `~/.dsh/rtk/*.jsonl` 而无法按时间戳和内容唯一
归属，请改为串行，或给每个 run 独立的 HOME/profile 并记录差异；否则在数据中
把日志归属标为“不可判定”，不能猜。

### 3.3 记录内容（每个 run）

每个 run 保存一份 JSON 与最终答案原文（及原始会话日志路径或内容 hash）：

- `runId`、`scenario`、`condition`（ON/OFF）、`repetition`、`order`（OFF→ON 或
  ON→OFF）、`startedAt`/`endedAt`、`sessionId`、worker/subagent 名称。
- `plugin`（版本、commit）、`model`（provider/model/effort）、prompt 的
  SHA-256、提示模板版本、DSH/rtk 版本、夹具 git status hash（前后各一）。
- 环境快照：`offFileStart`/`offFileEnd`（是否存在）、`appliedJsonHashBefore`/
  `After`、开始时 `rewrites.jsonl`/`guards.jsonl` 的行数或字节偏移（用于计算
  本次 run 的新增记录）。
- **工具轨迹**：每次工具调用的名称与参数（尤其是 bash 的 `command` 原文）、
  返回结果的 bytes/lines、该命令是否被改写（`rewrites.jsonl` 的 `to`）、是否
  受保护（`guards.jsonl`）、是否发生 recall 成功或失败；若 recall 失败，还要
  记录是否触发一次 grep 回退、重跑次数及成败，以及最终 `result()`/`observed`
  的 stdout/stderr 与退出码来自回退结果还是原 RTK 结果。还要记录模型是否改用
  原生 `grep`/`read` 等工具而没有调用 bash（这表示插件没有触发机会）。
  改写后的真实命令可能不在会话输入里：以 `rewrites.jsonl` / `guards.jsonl` 的
  `to` / `effective` 补充，并保留 from/effective 对照。
- **模型用量**：逐模型调用保存原始 `inputTokens`、`cacheReadTokens`、
  `outputTokens`、`totalTokens`（以及模型调用序号、时间）；不要只存累计值。
- 最终答案原文、对 expected_facts 的逐项匹配、正确性判定与备注。
- 失败/超时/工具错误/用户中断等异常及其阶段；不要静默丢弃。

## 4. 用量口径与分析

### 4.1 必须同时给出的 token 口径

1. **全 session 总量**：对全部模型调用求和的 prompt tokens、输出 tokens 与
   total tokens。建议定义
   `full_prompt = Σ(inputTokens + cacheReadTokens)`，`full_output = Σ(outputTokens)`，
   `full_total = Σ(totalTokens)`；同时报告模型调用次数。
   `cacheReadTokens` 是否计入取决于宿主日志字段语义，必须在 manifest 中写清
   公式；如果逐调用字段彼此不一致，分别报告原始和与模型调用计数，不要强行
   归一。全 session 包含大量固定系统提示，不能单独用来判断插件收益。
2. **增量（工具回路）**：从首轮之后的模型调用开始求和
   `Σ_{i >= 2} totalTokens_i`（或等价地 `full_total - first_call_total`），并
   单独列出首轮调用的 prompt tokens 作为固定基线。若只有一次模型调用，
   增量记 `N/A`，不要伪造为 0 收益。报告每 run 的模型调用数，避免调用次数
   变化把总量差异伪装成单次效率变化。
3. **工具结果 token**：统计实际返回给模型的工具消息/输出文本的 token（使用
   固定分词器），并同时给出 bytes、lines 与按工具名的拆分；必须区分原始
   工具输出和经过 guard 恢复后模型最终看到的输出。若日志无法还原某条工具结果
   的 token，标为缺失，不使用 `rtk gain` 代替。
4. **正确性**：用预先定好的 expected_facts 逐项核验最终答案，并额外核验 ON
   的最终工具输出是否保留了关键事实（否则“答案对但工具输出被截断”会被漏掉）。
   给出 pass/partial/fail、命中/缺失事实清单与人工判读备注。
5. **工具调用与选择**：总工具调用数、各工具计数（尤其 bash）、是否触发改写、
   guard 事件数与恢复成败；按 `bash 调用存在/不存在` 分层报告，不能把模型没
   选 bash 的 run 当作插件失败或成功。`guards.jsonl` 的
   `reason: "recall-failed"` 要区分“recall 失败后 grep 回退成功”和“回退也
   失败”：前者最终输出/退出码来自一次原 grep 重跑，不能只凭 guard 日志标为
   有损；后者才保留原 RTK 输出。
6. **时间**：记录 run 开始/结束与工具耗时（墙钟），作为辅助指标。报告单位
   与是否包含排队/重试；小样本不据此宣称加速。
7. **可选的 `rtk gain`**：若记录，仅作 rtk 自报的次级参考，注明来源与估算性质；
   **不得**把它写成真实计费或模型实际节省的 token。

### 4.2 汇总规则

- 以场景为基本单位做 ON/OFF 配对差：`Δ = ON - OFF`，同时给绝对差、相对差与
  每次重复的差；报告逐场景均值/中位数/范围和整体宏平均（场景等权）以及按
  模型调用/工具调用的汇总。小样本不做显著性结论；可给区间但必须说明方法。
- 全 session、增量（工具回路）、工具结果 token 三套口径都要展示；不要把全
  session 的百分比当成“插件一般节省”。至少同时报告首轮基线、调用次数、增量
  token 与工具结果 token。
- 单独展示具有极端大输出的场景/命令；给出**去掉最大单例后**的汇总，以及按
  small/medium/large 输出规模的分层结果，防止一条大 grep 掩盖一般情况。
- 按场景类别（natural、shell-explicit、test 等）与是否实际触发改写分层。
  可附“已触发 run”的配对结果，但必须和全部 runs 分开列；**不得**把仅触发
  run 的节省当作默认策略的一般收益。
- 质量门优先于 token：若出现 expected_fact 丢失、ON 最终输出仍含未恢复的
  `rtk recall` 提示、退出码/超时分类与 OFF 不一致、重复执行导致副作用、
  恢复失败被吞掉或日志矛盾，必须把该场景列为有损/失败并保留原始证据；不能
  因为平均 token 更低就宣称升级成功。grep recall 失败但回退成功的 run 以
  回退后的最终输出判定正确性，并核验只重跑了一次；不要只看 `recall-failed`
  就判失败，也不要忽略“重跑本身产生副作用/二次执行”的风险。
- 在报告中明确区分“本次实测”“合理推断”“未验证”；写明模型、夹具、默认
  白名单、样本量与重复次数，不把单模型/单夹具结论外推到所有模型与仓库。

### 4.3 报告表格骨架

| 场景 | 重复次数 | OFF 全session（prompt/输出/total） | ON 全session | Δ 首轮后增量 | ON 工具结果 tokens | 正确性 OFF→ON | bash/改写/恢复 | 备注 |
|---|---:|---:|---:|---:|---:|---|---|---|

同时附：按类别与输出规模分层的汇总表、逐 run 明细（JSON/CSV）、失败 run
清单、原始最终答案、日志增量与重现命令。

## 5. 0.2 升级快速验证命令

以下命令用于**验证升级实现**，不等价于第 2–4 节的多轮 A/B 估计。示例路径按
本机当前工作区设置；换机器或移动夹具时改这两个变量即可。评测数据不是插件
运行依赖。

```sh
PLUGIN=/Users/shibi/Documents/deepseek-harness/default-workspace/dsh-rtk
EVAL=/Users/shibi/Documents/cursor-test/rtk-test
```

### 5.1 单元与回归测试

```sh
cd "$PLUGIN"
npm test
```

应运行并通过 `test/rewrite.test.mjs`、`test/policy.test.mjs`、
`test/guard.test.mjs` 三组。`rewrite` 用例会调用真实 `rtk`，本机 `rtk` 需在
`PATH` 中；已知验证环境为 `/opt/homebrew/bin/rtk` 1.4.0。测试只读夹具/插件
仓库，不创建 `~/.dsh/rtk/off`，也不修改 `package.json`。当前套件还覆盖转义
感知的 token 化（反斜杠/引号内的操作符不拆段，转义参数内的额外 `rtk` 被拒、
合法 `rtk` 文本保留）、ANSI-C/本地化引号边界（未转义且不在引号内的
`$'...'`/`$"..."` 保守拒绝，不自动改写/注入/恢复或生成手动前缀）、未建模
展开/复合语法边界（未引用/未转义的 `${...}`/`$[...]`/`$((...))`/`$(...)`、
子 shell/括号、进程替换与 `[[`/`]]` 保守拒绝，普通 `$VAR` 及引号内/转义后的
`${...}`/`$[...]` 展开保持合法）、前缀校验的严格化（参数位置新增/重复 `rtk`
与双重前缀被拒，原文自带的 rtk 参数保留）以及 grep recall 失败后的回退：
`result()` 与
`observed` 的 stdout/stderr/退出状态一致、最多重跑一次、重跑失败保留原 RTK
输出/退出码。

### 5.2 策略抽查（只读，不执行被改写命令）

```sh
cd "$PLUGIN"
node --input-type=module <<'EOF'
import { normalizeConfig, rewritePlan } from "./lib/index.js";
const config = normalizeConfig({ log: false });
const commands = [
  "grep -n INFO logs/build.log",
  "grep --max 50 -n INFO logs/build.log",
  "git status --short",
  "git log -6 --oneline",
  "git diff --stat",
  "git -C . diff --cached --stat",
  "git -C . diff",
  "pytest -q",
  "npm test",
  "npm run test",
  "grep -n INFO logs/build.log && echo done",
];
for (const command of commands) {
  const plan = await rewritePlan(command, config, "");
  console.log(JSON.stringify({ command, effective: plan.command, guarded: plan.guarded, reason: plan.reason }));
}
EOF
```

预期（在 rtk 1.4.0 下）：

| 原命令 | `effective` | `guarded` / `reason` |
|---|---|---|
| `grep -n INFO logs/build.log` | `rtk grep --max-len 100000 --max 100000 -n INFO logs/build.log` | `true` / `rtk` |
| `grep --max 50 -n INFO logs/build.log` | `rtk grep --max 50 -n INFO logs/build.log` | `false` / `rtk`（显式上限，不注入不恢复） |
| `git status --short` | 原样 | `false` / `rejected` |
| `git log -6 --oneline` | 原样 | `false` / `rejected` |
| `git diff --stat` | 原样 | `false` / `rejected` |
| `git -C . diff --cached --stat` | 原样 | `false` / `rejected` |
| `git -C . diff` | `rtk git -C . diff` | `false` / `rtk` |
| `pytest -q` | `rtk pytest -q` | `true` / `rtk` |
| `npm test` | `rtk npm test` | `true` / `manual-test` |
| `npm run test` | `rtk npm run test` | `true` / `rtk` |
| `grep -n INFO logs/build.log && echo done` | 原样 | `false` / `rejected` |

只读运行还可能读取本机 rtk 配置/缓存；它不会执行 grep/pytest/npm，不会改动
夹具。若 `rtk` 版本不同，以实际提案为准并记录版本，不要为了通过抽查改策略。
转义参数遵循同一策略：`grep -n a\|b file` 中的 `\|` 是参数内容，预期改写为
`rtk grep --max-len 100000 --max 100000 -n a\|b file`（由 `npm test` 回归覆盖）；
未转义的 `|`、`;`、`&` 仍会被视为分隔符/复合结构。`grep -n $'a|b' file`、
`grep -n $"a|b" file` 属于未建模的 ANSI-C/本地化引号，预期原样不改写；而
`grep -n '$' file` 中的单引号字面 `$` 不是该构造，仍可正常改写（两者均由
`npm test` 覆盖）。未引用/未转义的 `${...}`、`$[...]`、`$((...))`、子 shell/
括号、进程替换与 `[[`/`]]` 同样预期原样不改写（例如
`grep -n ${x:-a|b} file`、`git diff $[1|2]`、`git diff $((1|2))`、
`git diff <(git diff)`）；普通 `$VAR` 与引号内/转义后的 `${...}`/`$[...]`
展开仍可改写（如 `grep -n $VAR file`、`git diff "${x:-a|b}"`、
`grep -n \${x:-a} file`），由 `npm test` 覆盖。

### 5.3 真实 DSH 路径 smoke（合并/加载升级后）

在真实 DSH shell 工具中执行（不是模拟句柄），建议在夹具目录
`$EVAL/v2/fixtures/repo` 下逐条验证；所有命令只读，不提交、不修改夹具。
先记录：

```sh
wc -l "$HOME/.dsh/rtk/rewrites.jsonl" "$HOME/.dsh/rtk/guards.jsonl" 2>/dev/null
ls "$HOME/.dsh/rtk/off" 2>/dev/null || echo "off absent"
git -C "$EVAL/v2/fixtures/repo" status --porcelain | shasum -a 256
```

然后核对：

1. `grep -n INFO logs/build.log`：`rewrites.jsonl` 的新增记录应含
   `--max-len 100000 --max 100000`。0.3 下模型收到的是折叠摘要：应包含
   `[fold x…]` 组、`| first` / `| last` 锚点、唯一语义行（如 `build finished …`、
   `summary …`、migration 失败/回滚）以及末尾的
   `[full output: rtk recall <hash> --full]`；`guards.jsonl` 成功事件应为
   `recovered: true, folded: true`，`deliveredBytes < recoveredBytes`。不能再
   要求 stdout 仍然是 254 行全文；核对事实时用语义检查（例如 heartbeat 的
   `elapsedSec={2..144 step 2}` 是否包含 80、`stage=test` 是否保留），不要只做
   连续子串匹配。若 `guards.jsonl` 没有提示，应透传原 RTK 输出并记
   `reason: "no-recall-hint"`；若记录 `reason: "recall-failed"`，受保护 grep
   会在 `done` 前最多重跑一次原命令：回退成功时最终 stdout/stderr 与退出码与
   该次重跑一致（`result()` 与 `observed` 一致，输出为完整原文、不折叠）；只有
   回退也失败时才保留原 RTK 输出/退出码。不要只看到 `recall-failed` 就判定
   最终有损，也不要把这次回退当作模型额外发出的独立命令重复计数。
2. `git status --short`、`git log -6 --oneline`、`git diff --stat`、
   `git -C . diff --cached --stat`：命令正常运行，但 `rewrites.jsonl` 不应新增
   改写记录（默认 skip）；`git -C . diff` 则应新增 `rtk git -C . diff` 记录。
3. `grep --max 50 -n INFO logs/build.log`：改写后保持用户上限（无注入参数），
   不应产生 `guards.jsonl` 的恢复事件；若 RTK 截断，提示可能留在输出里。
4. 测试命令：`PYTHONDONTWRITEBYTECODE=1 pytest -q`（在合适测试副本上，避免
   污染夹具）、`npm test`、`npm run test`（夹具仓库，只读）。应被策略接受且
   进入 guard；退出码与 OFF 对照一致，失败信息的预期事实不丢失。测试命令
   若恢复失败不会重跑（避免副作用），只保留原 RTK 结果。
5. `grep -n INFO logs/build.log && echo done`、`cd . && grep -n INFO logs/build.log`：
   含受保护命令的复合命令应整条不改写（无新增 rewrite 条目）。
6. 退出时复查：`~/.dsh/rtk/off` 不存在、夹具 `git status --porcelain` 哈希与
   开始时一致、`~/.dsh/rtk/applied.json` 未被单条命令改写、无遗留后台进程。

查看日志时优先用 `tail -n` 对应新增条目；`guards.jsonl` 只在 `log: true` 时
产生。`rtk gain` 可以用来确认 rtk 自身有活动，但**不能**用来证明恢复完整性、
退出码一致或真实费用节省。以上 smoke 结果应记入升级验证报告，并与 OFF 的
对照数据分开；若要给“一般节省多少”的结论，必须回到第 2–4 节的多轮 A/B。

## 6. 证据归档与结论纪律

- 每轮保存：`manifest.json`、`runs/<condition>/<scenario>.json`（含原始用量、
  工具轨迹、最终答案）、原始会话日志定位信息、日志增量、失败/异常清单、
  分析脚本与汇总表。
- 分析脚本必须能从原始 JSON 重新算出所有汇总数字；在报告中给出脚本入口与
  一条重算命令。不得手工修改统计结果而不留记录。
- 结论模板：“在【模型/版本/夹具/默认策略】下，完成【n】次重复；按【全
  session / 首轮后增量 / 工具结果】口径，场景宏平均 Δ 为……；正确性
  【pass/partial/fail】；出现的关键事实丢失/恢复失败为……。样本小，不能外推
  为普遍节省。”不要写“RTK 平均省 X%”或把 `rtk gain` 当账单。
- 若 0.2 改动策略或 rtk 版本，旧结果只作为历史对照，不替代新一轮重复测量。

## 7. 0.3 grep 折叠验收补充

0.3 的 `lib/fold.js` 是纯字符串函数，无网络、无 rtk 调用；`npm test` 的
`test/fold.test.mjs` 覆盖模板折叠、minGroup 边界、多路径、区间格式化、
高基数 token、顺序保持、无收益回退与确定性。另用真实夹具和真实 recall 输出
对落盘 JS 实现做离线核对（`/Users/shibi/Documents/cursor-test/rtk-test/upgrade-v4/out/`
保存 `js-*.txt` 与 `metrics`；输入与产物均为只读夹具的副本）：

- V2 `grep-large-info`：原始 grep 254 行 / 28,029 B / 10,170 cl100k tokens；
  RTK 截断版 924 tokens 但丢 3/5 基准事实。JS 折叠原始输出为 4,760 tokens
  （−53.2%）。真实 recall 全文（`path:line:` 前缀）为 254 行 / 36,157 B /
  12,456 tokens；折叠并按 guard 追加下钻句柄后为 121 行 / 16,832 B /
  **5,851 tokens**（相对完整 recall 全文 −53.0%，相对原始 grep −42.5%）。
  基准事实逐字 4/5、语义 5/5（`heartbeat elapsedSec=80 stage=test` 表示为
  `elapsedSec={2..144 step 2}` + `stage=test`）；其余 22 个关键项逐字保留。
- V1 `grep-info`（1,445 行 / 212,671 B / 77,829 tokens）：JS 折叠版 1,388
  tokens（−98.2%），7 个基准事实中 6 个逐字保留（丢失中间行时间戳
  `27:2026-01-15T08:00:26.000Z`，属已声明的有损面；首末锚点与末行 trace 保留）。
- 验收口径：`recovered && folded` 时必须 `deliveredBytes < recoveredBytes`；折叠
  失败/无收益/空输入回退完整原文（`folded: false`）；非 grep 的受保护命令
  `folded: false`；`pytest`/`npm test` 的完整恢复行为不得改变。
- 事实清单应包含头/中/尾标识、状态/失败/汇总、首末时间与重复家族范围内的值；
  对折叠族做语义检查，并记录已知损失（重复组内逐行关联、非锚点时间戳、
  高基数 token 具体值）。
