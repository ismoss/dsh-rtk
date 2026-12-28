# @local/dsh-rtk

本地 DeepSeek Harness 插件：在支持的 shell 命令执行前调用本机
[rtk](https://github.com/rtk-ai/rtk)（Rust Token Killer），把改写后的命令交给
DSH 执行，让模型读到更省 token 的输出。0.2 起只改写有明确收益或可自动恢复的
命令形态；已知低收益/有损形态默认不碰，受保护的 `grep` 与测试命令在 RTK 截断
时自动用 `rtk recall --full` 恢复完整输出。0.3 起，受保护 grep 的恢复文本会先
折叠重复模板、保留唯一语义行与首末锚点，并附 recall 下钻句柄；`python -m pytest`
与 `python3 -m pytest` 也纳入受保护的 pytest 改写。

当前版本 **0.3.0**。本包最初基于 [ismoss/dsh-rtk](https://github.com/ismoss/dsh-rtk)
0.1.0（MIT）；0.2.0/0.3.0 在本地演进，策略层在 `lib/policy.js`，恢复层在
`lib/guard.js`，grep 折叠在 `lib/fold.js`，`lib/index.js` 负责 DSH/Cordis 集成。
`LICENSE` 保留上游版权。

## 要求

- DeepSeek Harness 提供 `ctx.shell.execute` 与 Cordis
  `Symbol.for("cordis.original")` service proxy（已在 DSH 0.4.0-rc.1 / Cordis
  4.3.0 验证）。
- `rtk` CLI 需支持 `rtk rewrite -- <command>` 与 `rtk recall <hash> --full`。
  本机使用 `/opt/homebrew/bin/rtk`（Homebrew rtk 1.4.0），已写入本包
  `cordis.patch.yml`。升级后的恢复链路在真实 `grep` 被截断时依赖
  `rtk recall` 能取回对应 hash。

## 默认策略（0.3）

0.2 刻意收窄默认范围：只保留有实测依据或可恢复的形态，其余保持原样，需要时
显式 opt-in。0.3 沿用同一默认范围（未放宽命令）。

| 类别 | 默认值 |
|---|---|
| `commands`（允许改写） | `grep`、`git diff`、`pytest`、`npm test`、`npm run test` |
| `skip`（优先拒绝改写） | `git status`、`git log`、`git show`、`git diff --stat`、`diff` |

- 每个被 RTK 改写的段都必须命中 `commands` 且不命中 `skip`；任何一段不允许，
  整条命令按原文执行。
- `skip` 优先于 `commands`。`git diff --stat` 虽以允许的 `git diff` 开头，仍被
  跳过；`git status`、`git log`、`git show`、`diff` 默认不再改写。
- 只有 `rtk rewrite` 返回可用提案、且候选通过纯插入/token 不变式检查时才执行
  改写；缺 rtk、超时、退出码异常、解析失败、提案被策略拒绝或注入失败，都执行
  原命令。
- 已是 `rtk` 命令（包括环境变量、`env`/`command`/`exec` 前缀包装的 `rtk`）不会
  被二次包装，也不受本插件的恢复保护。

### 选择器语义

`commands` 与 `skip` 的元素是“空格分隔的 token 选择器”（大小写不敏感）。
命令与选择器共用同一套转义感知的 token 化（引号/反斜杠决定 token 与段边界，
见下文“转义与 token 化”），选择器按 token 比较。

- **非 git 选择器是前缀匹配。** `grep` 命中任意参数的 `grep`；`pytest` 命中
  `pytest -q`；`npm test` 只命中 `npm test ...`，不命中 `npm run test`；
  `npm run test` 单独匹配 `npm run test ...`。多 token 选择器按原顺序逐个匹配
  开头 token；要限制参数时也按这个前缀顺序写（如 `grep --max`）。
- **git 选择器先规范化全局选项，再匹配子命令和参数。** `rtk git -C path diff`、
  `rtk git -c core.pager=cat diff`、`rtk git --no-pager diff` 都规范成
  `git diff`。规范化会跳过 `-C`、`-c`、`--git-dir`、`--work-tree`、
  `--namespace`、`--super-prefix`、`--config-env`、`--attr-source` 的独立参数，
  以及 `-C...`、`-c...`、`--git-dir=...`、`--work-tree=...`、`--namespace=...`、
  `--super-prefix=...`、`--config-env=...`、`--attr-source=...`、
  `--exec-path=...`、`--list-cmds=...` 的附值写法；其他全局开关（如
  `--no-pager`、`-p`）跳过自身。
  `git diff` 匹配 diff 子命令；`git diff --stat` 还要求 `--stat` 出现在该
  子命令参数中，顺序不限，`--stat` 也匹配 `--stat=80`。因此默认 skip 的
  `git diff --stat` 会命中 `git diff --cached --stat`、`git diff --stat=80`、
  `git -C path diff --cached --stat`。
- **环境变量前缀与包装不会绕过选择器。** 命令真正开始前的 `VAR=value`、
  `env`、`command`、`exec` 会被跳过；因此 `GIT_OPTIONAL_LOCKS=0 git log`、
  `env FOO=bar git log` 仍被默认 skip 命中。无法识别的包装（如 `sudo rtk ...`）
  若在改写段里出现 `rtk` 会被保守拒绝。
- **转义与 token 化。** 扫描命令和选择器时按 shell 引号/反斜杠规则识别 token
  边界：单引号内全部字面，反斜杠不转义；双引号内反斜杠只转义 `$`、反引号、
  `"`、`\` 和换行，其他字符前的反斜杠保留字面；单引号外的反斜杠转义下一个
  字符，被转义的 `|`、`;`、`&`、`<`、`>`、`(`、`)`、空白等不再作分隔符或
  元字符。因此 `grep -n a\|b file`、`grep -n a\;b file`、`grep -n a\&b file`、
  `grep -n 'a\|b' file`、`grep -n "a\"b|c" file` 都被视为单条简单命令，参数中的
  转义操作符原样保留；未转义的 `a|b`、`a;b`、`a&b` 仍按管道/分隔/后台处理。
  未转义且不在引号内的以下构造都属于扫描器未建模语法，命令或候选命令含任一
  种时一律保守拒绝（不自动改写、不注入、不恢复，也不生成 `npm test` 手动
  前缀）：ANSI-C/本地化引号 `$'...'`/`$"..."`；参数/算术/命令展开
  `${...}`、`$[...]`、`$((...))`、`$(...)`；未引用的子 shell/分组括号
  `(`、`)` 与进程替换 `<(…)`、`>(…)`；以及未引用的 `[[`/`]]` 条件表达式
  token。即使候选只是普通 `rtk` 纯前缀插入或精确 grep 注入也会整条拒绝；
  扫描器不猜测这些语法的分组或分隔符。例如 `grep -n $'a|b' file`、
  `grep -n $"a|b" file`、`grep -n ${x:-a|b} file`、`git diff $[1|2]`、
  `git diff $((1|2))`、`git diff <(git diff)`、
  `git diff && [[ git diff && git diff ]]`、`npm test ${x:-a}`、`git diff $'a'`
  都会保持原样。
  普通简单变量 `$VAR` 仍可改写；引号内或反斜杠转义后的 `${...}`、`$[...]`
  与括号属于普通参数文本，例如 `grep -n $VAR file`、
  `git diff "${x:-a|b}"`、`git diff '$[1|2]'`、
  `grep -n '${x:-a|b}' file`、`grep -n \${x:-a} file`、
  `grep -n "<(x)" file`、`grep -n \(a\|b\) file` 仍按原规则接受。
  单引号内字面 `$`（如 `grep -n '$' file`）、转义 `$` 后的普通引号
  （`grep -n \$'x' file`）以及双引号内的 `$'` 文本（`grep -n "$'a'" file`）
  不是 ANSI-C 构造，仍按普通引号规则处理；`$()`/`$((...))` 与反引号命令
  替换仍受原有形状限制（即使出现在引号内也会被拒绝）。
- **token 不变式。** 每个原始命令段只能保持原样，或在其命令位置单次插入一个
  `rtk`/`rtk.exe`；不能增删改任何参数、引号/转义内容或命令分隔符。参数位置
  额外出现或重复的 `rtk`/`rtk.exe`、双重 `rtk` 前缀都会被拒绝（例如相对
  `git diff`，`rtk git diff rtk`、`rtk rtk git diff`、`rtk git diff "rtk"` 都
  不接受）；原文本来就有的合法 `rtk` 文本/参数必须原样保留（如
  `git log --grep rtk` → `rtk git log --grep rtk`、`grep -n 'rtk grep' file`
  仍可加前缀、`grep -n a\|rtk file` → `rtk grep -n a\|rtk file` 仍接受）。
  转义操作符或引号内的参数也受同一 token 比较约束：相对 `grep -n a\|b file`，
  在转义操作符里塞入 `rtk` 的候选、在 `"a\"b|c"` 中插入 `rtk` 的候选，以及
  末尾追加额外 `rtk` token 的候选都会被拒绝。显式例外有两个：下面 P0 所述、
  紧跟 `rtk grep` 的精确安全参数注入，以及 P3 所述 `python -m pytest` /
  `python3 -m pytest` → `rtk pytest` 的逐 token 等参数变换。直接调用
  `acceptRewrite` 且没有原始命令可
  对照时，参数里的 `rtk`/`rtk.exe` token 会被保守拒绝；双重 `rtk` 前缀永远
  拒绝。原命令或候选含未转义且不在引号内的未建模语法（`$'...'`/`$"..."`、
  `${...}`、`$[...]`、`$((...))`、`$(...)`、未引用括号/子 shell、`[[`/`]]`
  等）时整条拒绝，即使候选只是普通 `rtk` 纯前缀插入或精确 grep 注入。
- **受保护命令只在简单单条命令里改写。** `grep`、`pytest`、`npm test`、
  `npm run test` 的原命令和改写命令都必须是简单命令，否则整条拒绝，原命令执行。
  非受保护命令（如 `git diff`）仍可在满足全部策略与不变式的复合命令中被改写
  （例如 `cd .; git diff`）；但只要复合命令里含受保护的 rtk 段，就整条拒绝。
- **简单命令**指：命令任意位置都没有换行（即使位于引号内或反斜杠转义后）、
  `$(` 或反引号；引号必须闭合；且不含未加引号且未被反斜杠转义的 `&&`、`||`、
  `|`、`;`、`&`、`<`、`>`、`(`、`)`。引号/反斜杠转义的元字符不算（规则见
  “转义与 token 化”），例如 `grep -E "a|b" file`、`grep -n a\|b file`、
  `grep -n 'a\|b' file`、`grep -n "a\"b|c" file` 是简单命令；`grep ... 2>&1`、
  未转义的管道/重定向/后台/分号/逻辑运算/分组以及命令替换、多行都不是。
  未转义且不在引号内的 `$'...'`/`$"..."`、`${...}`、`$[...]`、`$((...))`、
  `$(...)`、未引用的 `(`/`)`（含子 shell、分组、进程替换 `<(…)`/`>(…)`）以及
  未引用的 `[[`/`]]` 也保守判为非简单命令/未建模语法，扫描器不对其分组做
  猜测；普通 `$VAR`、引号内或转义后的 `${...}`/`$[...]`/括号仍按普通参数
  文本处理。

## 配置

编辑本包 `cordis.patch.yml` 中 `id: dsh-rtk` 的 `config:`。Plugins 页只负责
启用/停用整包或整行。

| 字段 | 默认值（代码） | 说明 |
|---|---|---|
| `enabled` | `true` | `false` 时仍挂载，但直接透传原命令。 |
| `rtk` | `rtk`（Windows 为 `rtk.exe`）；本机配置为 `/opt/homebrew/bin/rtk` | `rtk rewrite` / `rtk recall` 使用的可执行文件；绝对路径可避开桌面应用 `PATH` 限制。 |
| `commands` | `grep`, `git diff`, `pytest`, `npm test`, `npm run test` | 允许的选择器数组；缺省或空数组用默认；显式非空数组**整体替换**默认，不是追加。旧式 `commands: ["git"]` 仍有效。 |
| `skip` | `git status`, `git log`, `git show`, `git diff --stat`, `diff` | 跳过的选择器数组；缺省/null 用默认；显式数组整体替换默认；显式 `[]` 才完全关闭跳过。 |
| `timeoutMs` | `2500` | 单次 `rtk rewrite` 与单次 `rtk recall` 的超时；超时按失败处理。 |
| `log` | `false`；本机配置为 `true` | 追加 `rewrites.jsonl` 与 `guards.jsonl`。 |
| `debug` | `false` | 追加 `calls.jsonl` 调试往返记录（命令与 `rtk rewrite` 元数据）。 |

默认值（本机 `cordis.patch.yml` 实际只显式设置了 `rtk` 与 `log`）：

```yaml
config:
  enabled: true
  rtk: /opt/homebrew/bin/rtk
  commands:
    - grep
    - "git diff"
    - pytest
    - "npm test"
    - "npm run test"
  skip:
    - "git status"
    - "git log"
    - "git show"
    - "git diff --stat"
    - diff
  timeoutMs: 2500
  log: true
  debug: false
```

### opt-in 示例

放宽到整个 git 及少量其他工具，但保留默认跳过。注意显式 `commands` 会替换默认
列表，所以要把仍想保留的默认项一起写上；`git` 是粗粒度选择器，会放行全部
git 子命令（再由 skip 过滤）：

```yaml
config:
  commands:
    - git
    - grep
    - pytest
    - "npm test"
    - "npm run test"
    - docker
    - curl
  # skip 缺省，仍是默认的 5 项；要调整就显式写全
  skip:
    - "git status"
    - "git log"
    - "git show"
    - "git diff --stat"
    - diff
```

接近 0.1.0 的宽白名单（同时显式 `skip: []` 放开全部跳过）如下。**这是高风险
选择**：会重新启用已被证明零/负收益或被截断的 `git status`/`git log`/
`git show`/`git diff --stat`/`diff`，并让 `rg`、`pnpm` 等 opt-in 命令没有 P0
恢复保护（只有 `grep`、`pytest`、`npm test`、`npm run test` 受保护）：

```yaml
config:
  commands:
    - git
    - gh
    - glab
    - docker
    - kubectl
    - oc
    - dotnet
    - cargo
    - npm
    - pnpm
    - bun
    - bunx
    - npx
    - tsc
    - eslint
    - prettier
    - jest
    - vitest
    - playwright
    - prisma
    - next
    - ng
    - aws
    - psql
    - curl
    - wget
    - rg
    - grep
    - ast-grep
    - diff
    - tree
    - json
    - deps
  skip: []
```

只写 `skip: []` 但保留默认 `commands` 时，默认只放行那 5 个选择器，`git log`、
`git status` 等仍不会被改写；要恢复它们必须显式加入 `commands`（如 `git` 或
具体子命令选择器）。`rg` 即使加入 `commands` 也没有 grep 的自动注入/恢复；
`pnpm`、`vitest` 等同理，风险由显式 opt-in 者承担。

## P0：grep 保护、自动恢复与关键信息折叠

仅当原命令是单条简单 `grep`、候选被策略接受、且原命令不含显式
`--max`/`--max-len` 时，插件进入受保护 grep 流程：

1. **注入安全上限。** 在 `rtk grep` 后紧接插入 `--max-len 100000 --max 100000`，
   例如 `grep -n INFO logs/build.log` 会变成
   `rtk grep --max-len 100000 --max 100000 -n INFO logs/build.log`。这避免 RTK
   用更小的默认值缩短行或提前截断。策略层只承认这个精确序列紧跟 `rtk grep`
   的注入，任何其他参数改动都拒绝；注入失败时放弃改写，执行原命令。
2. **显式上限是例外。** 原命令中只要出现 `--max`、`--max-len` 或
   `--max=N`/`--max-len=N` 形式的 token（不区分大小写），就**不注入安全参数、
   不自动恢复、也不替换输出**。如果该命令仍被白名单接受，它只按
   `rtk grep` 加用户原参数执行，完全尊重用户的上限；RTK 若截断并给出
   `rtk recall` 提示，提示会原样留在模型看到的输出里。
3. **自动 recall。** 简单 grep 默认受保护执行后，插件从 stdout 中匹配
   `rtk recall <hash>` 提示（16 进制 hash，去重并保持出现顺序；匹配不区分
   大小写），对每个 hash 执行 `rtk recall <hash> --full`。recall 使用原命令的
   workdir、合并后的进程/命令环境、与 `timeoutMs` 相同的超时以及 32 MiB
   输出缓冲。全部成功时按 hash 顺序拼接全文；对 `grep` 再进入第 4 步折叠，
   其余受保护命令直接替换返回给模型的 `stdout.text`；`stderr`、退出码、超时/
   取消等其它结果字段保持不变。
4. **grep 恢复后的关键信息折叠（0.3）。** 仅对受保护 `grep` 的 recall 成功文本
   生效（`pytest` / `npm test` / `git diff` 与 recall 失败后的原命令重跑不折叠）。
   `lib/fold.js` 的纯函数 `foldGrepOutput(text)` 做确定性整理：
   - 兼容 `行号:正文` 与 `路径:行号:正文` 两种行格式；行内前导 ISO 时间戳只留在
     锚点里，不参与模板；按空白切 token 后把 URL / 8+ 位 hex / 数字归一化成模板。
   - 按 `(路径, token 数, 模板)` 分组；默认 `minGroup=4`。少于 4 行的组、无法解析
     的行、以及唯一模板行全部逐字保留；折叠块只在该组首次出现的位置输出，保持
     原始顺序。
   - 折叠块格式：`[fold xN [path ]L首[-L]末] 模板`（带路径时首末行号都带 `L`）+ `| first 原文首行` +
     `| last 原文末行`。模板中全组相同的 token（常量）只写一次；变化的 token 压成
     `{...}`：整数等差用 `a..b`（`step` 不为 1 时带 ` step N`），小集合用逗号
     列表（整数 ≤24 个、非整数 ≤12 个），更高基数用 `min..max (N vals)` 或
     `<N distinct>`。
   - 仅当该组折叠块比原始行更短才折叠；整体结果不比完整原文短、为空或异常时，
     使用完整原文。
   - 折叠文本末尾为每个 hash 追加 `[full output: rtk recall <hash> --full]`；
     `result()` 与后台/前台 `observed` 交付同一文本。完整原文仍可经
     `rtk recall <hash> --full`（或 `--grep` / `--from` / `--lines`）下钻。
   - **这是有损摘要**：重复组内多列之间的逐行关联不保留（各列分别压成区间/
     集合）；非首末行的精确时间戳不显示；高基数 token 的具体值只在首末锚点与
     recall 句柄中。首末锚点、所有唯一语义行与常量保证标识、失败、汇总等关键
     信息仍在。`guards.jsonl` 成功事件新增 `folded` 与 `deliveredBytes`。
5. **恢复失败不抛异常；受保护 grep 在 guard 生命周期内最多回退一次。** 任一
   hash 失败或缺失都按整体失败处理，不会交出拼接了一半的结果；同一 hash 的多个
   提示只查一次。recall 失败时：
   - 对受保护 `grep`，无论调用方通过 `result()` 还是 DSH jobs 使用的 `observed`
     读取，guard 都会在 `done` 完成前用原 `grep` 命令（不带 rtk）重跑一次，并
     等待该次重跑的结果。同一受保护句柄最多重跑一次；`result()` 与 `observed`
     共享这一次回退，不因读取顺序或重复读取再次重跑、重复输出。
   - **回退成功**：最终 `result()` 与 `observed` 的 `stdout`/`stderr` 都取自这次
     重跑，两份内容一致（`observed` 按 UTF-8 字节偏移读取，并保留
     `lossy`/`spillPath` 元数据）；`status`、`exitCode`、`signal`（以及可用的
     `sandbox`）也取向重跑结果，因此**最终退出码是原 grep 重跑的退出码**。
   - **回退失败**（启动/执行抛错、结果读取失败或返回非对象/空）：`result()` 与
     `observed` 都保留原 RTK 的 stdout/stderr 与退出码/状态，`done` 仍会完成、
     不会因该失败抛错或拒绝。
   - `pytest` / `npm test` / `npm run test` 不重跑（避免重复副作用），保留原
     RTK 输出、提示与退出码。
   - 失败事件写入 `guards.jsonl`（`log` 开启时，`reason: "recall-failed"`）；
     该事件不区分 grep 回退是否随后成功，最终是否完整要看实际 `result()`/
     `observed` 输出。
6. **后台 / observed 行为（DSH jobs 路径）。** 受保护命令运行期间及恢复/回退
   期间，`observed.stdout.readFrom()` 返回空串且不推进偏移，无增量 stdout
   流式交付；`done` 会等到 recall 与（grep 的）回退判定完成。为避免把 RTK 的
   截断内容或 stderr 先送进 job 流，受保护 grep 的 `observed.stderr` 在判定
   完成前也返回空串；`pytest` / `npm test` / `npm run test` 的 stderr 不等待。
   判定完成后：
   - recall 成功：`observed.stdout` 按 UTF-8 字节偏移交付恢复后的文本（grep 为
     折叠摘要 + recall 句柄，其它受保护命令为完整全文；虚拟偏移，`lossy: false`，
     无 `spillPath`）；stderr 取向原 RTK 流的 stderr。
   - 无 recall 提示：透传原句柄的 stdout 流与 stderr。
   - grep recall 失败且回退成功：`observed.stdout`/`stderr` 与 `result()` 一样
     全部取自重跑结果（按字节偏移读取，保留 `lossy`/`spillPath` 元数据），
     `status`/`exitCode`/`signal` 也随重跑结果；`done` 在回退结束后才完成。
     读取 `result()` 或 `observed` 的顺序不影响结果，不会第二次重跑。
   - grep recall 失败且回退也失败：`observed`、`result()`、`status`/`exitCode`/
     `signal` 保留原 RTK 结果与 RTK 流；不会泄漏重跑的中途内容。
   - pytest/npm 测试命令 recall 失败：不重跑，判定后透传原 RTK 流，`result()`
     保留原 RTK 输出和退出码。
   恢复/回退只改写 `result()`、`observed.stdout`/`observed.stderr`，以及回退
   成功时的 `status`/`exitCode`/`signal`（及可用 `sandbox`）；其余成员（如
   `kill()`、`readOutput()`）仍直接透传到原句柄，`kill()` 在回退重跑期间不会
   作用于重跑句柄，`readOutput()` 不做恢复/回退改写。
7. **成本提醒。** 截断后成功 recall 总会多一次本地 `rtk recall` 查询；0.2 把
   完整输出交给模型时，之前的 token 节省会全部消失。0.3 对 grep 折叠后通常能
   拿回一部分节省，但不保证比例（取决于重复行占比与内容形态），折叠结果也不会
   比完整原文更长。折叠是有损摘要（见第 4 步），完整原文仍在 recall 缓存中；
   `rtk recall` 依赖本机缓存：缓存被清、hash 失效、超时或超过 32 MiB 都会走
   上面的失败路径。

## P3：pytest / npm test / npm run test

- `pytest` 与 `npm run test` 走 RTK 自身的改写提案；`npm test` 在 RTK 没有返回
  提案（或返回的命令去掉首尾空白后与原命令相同）时，由插件在命令位置手动插入
  `rtk`，例如
  `npm test` → `rtk npm test`、`npm test -- --runInBand` →
  `rtk npm test -- --runInBand`、`A=1 npm test` → `A=1 rtk npm test`。手动前缀
  保留原始引号/空格与前置环境变量赋值，但同样必须通过策略选择器检查、
  简单命令检查与 token 不变式；它也只在 `npm test` / `npm run test` 这两个
  形态上触发，不处理 `npm install`、`npm run lint`、`npm run lint test`、
  `npm test:unit`、`npm run test:unit` 或含管道的命令。
- **0.3：`python -m pytest` / `python3 -m pytest` 受控支持。** 当 RTK 提案恰好
  是把命令位置的 `python -m pytest` / `python3 -m pytest` 换成 `rtk pytest`、
  且其余参数逐 token 不变时，策略显式接受该变换（`isPrefixInsertion` 仍只认纯
  插入）。前置变量赋值与 `env` / `command` / `exec` 包装原样保留；仍须命中
  `pytest` 选择器，受保护命令的简单命令限制照旧。`python3.12`、绝对路径的
  解释器、`-X`/`-u` 等解释器选项、`py.test`、`uv run pytest`
  （RTK 的提案 `uv run rtk pytest` 会依赖虚拟环境内的 rtk）、`poetry run` /
  `pdm` / `hatch` / `pipenv` 包装以及管道/复合命令仍不支持，保守按原命令执行。
- 这三个测试形态都是受保护命令：只在简单单条命令中接受，复合/重定向/后台等
  整条拒绝；执行后与 grep 使用同一 recall 恢复流程，但不注入 grep 专用
  flags。恢复成功替换 `stdout.text`（不折叠，保持完整全文），`stderr` 与
  退出码保持；recall 失败时不重跑原测试（与 grep 的一次回退不同），直接保留原
  RTK 输出/退出码。
- `pytest` 自己打印的 “Full output truncated” 不是 `rtk recall` 提示，不在恢复
  承诺范围内。默认不放开 `pnpm`/`vitest` 等未验证形态；显式 opt-in 后它们也
  没有自动恢复。

## 日志与可观测性

以下文件位于 `~/.dsh/rtk/`，仅 `log: true`（本机为真）时由插件异步追加，写入
失败不影响命令结果；单文件超过 512 KiB 时会在下次追加前截断重写。

- `rewrites.jsonl`：沿用 0.1.0 的改写日志，记录 `{at, from, to, cached?}`。`to`
  是最终执行命令（包含注入的 grep 安全参数）；命中进程内缓存也会记录。
- `guards.jsonl`（0.2 新增，0.3 扩展字段）：每次受保护命令执行后记录
  `{at, from, effective, recovered, recallHashes, recoveredBytes, deliveredBytes?, folded?, reason?}`。
  `from` 是原命令，`effective` 是实际执行的受保护命令（含注入参数）；
  `recovered` 为布尔值，`recallHashes` 是检测到的 hash 数组，
  `recoveredBytes` 是 recall 全文的 UTF-8 字节数；成功恢复时
  `deliveredBytes` 是实际交付文本（grep 折叠摘要 + 句柄，或完整全文）的字节数，
  `folded` 表示是否采用折叠。失败/无提示时带 `reason`：
  `no-recall-hint`、`recall-failed`、`result-error` 或 `guard-error`。**不记录
  命令输出正文**。成功恢复时无 `reason`。`reason: "recall-failed"` 只说明
  recall 失败；对受保护 grep，guard 还可能在之后成功回退到一次原命令重跑，该
  事件不会单独记录回退是否成功，需以实际 `result()`/`observed` 输出为准。
  未受保护或未改写的命令不会写这一文件。
- `calls.jsonl`：仅 `debug: true` 时记录每次 shell 调用命令和 `rtk rewrite`
  往返的元数据（截断后的 stdout/stderr 摘要），不记录命令执行输出。
- `applied.json`：插件加载时写入的配置痕迹（含 `enabled`、`commands`/
  `skip` 选择器数量等），**只证明插件加载过，不证明某次改写成功**。
- `rtk gain` / `rtk gain --history` 是 rtk 自己的估算，不是 DSH 模型 token
  账单，也不能代表真实计费；判断改写是否发生应看 `rewrites.jsonl`，判断恢复
  是否发生看 `guards.jsonl` 与模型实际收到的输出。

## 旁路与停用

- **`~/.dsh/rtk/off` 存在**：立即旁路。在每次 `ctx.shell.execute` 入口判断，
  不改写、不保护、不写 rewrite/guard 日志，原命令与原句柄直接透传；与 0.1.0
  相同，无需重载。
- **`DSH_RTK=off`** 存在于 DSH 宿主进程环境：同样旁路（仍与 0.1.0 相同；这是
  宿主进程环境，不是单条命令的临时变量）。
- **`enabled: false`**：配置级停用，仍在 Plugins 页挂载，但直接透传。
- Plugins 页关闭本行或移除本包，或 `~/.dsh/rtk/off` 临时停用。

## 从 0.1.0 升级与回滚

**0.2.0 → 0.3.0：** 默认 `commands` / `skip` 不变；新增 `python -m pytest` /
`python3 -m pytest` 的受控改写；受保护 grep 在 recall 成功后的模型可见 stdout
改为结构化折叠摘要 + recall 句柄（完整原文仍可下钻），`guards.jsonl` 成功事件
新增 `folded` / `deliveredBytes`。回滚到 0.2.0 可切回发布提交 `9f0f0fb` 并重新
加载；0.3 的折叠与 pytest 变换不会被 0.2.0 使用。

升级不修改 DSH profile、全局 rtk 配置或旧评估文件；新增的 `guards.jsonl` 是
附加日志。配置字段保持向后兼容，但默认策略有意改变：

- 不写 `commands`：0.1.0 的 33 项工具白名单被收窄为 `grep`、`git diff`、
  `pytest`、`npm test`、`npm run test`；`git status`、`git log`、`git show`、
  `diff`、`git diff --stat` 等默认不再改写。原先依赖的 `rg`、`docker`、
  `pnpm`、`vitest` 等需要显式加入 `commands`（见上面 opt-in 示例）。
- 显式写了旧式 `commands`（如 `["git", "grep"]`）：仍被接受，但 0.2 新增的
  默认 `skip` 会先过滤 `git status`、`git log`、`git show`、`git diff --stat`、
  `diff`；要恢复旧行为，按需调整或显式 `skip: []`。显式 `skip` 数组整体替换
  默认；只有 `[]` 是完全关闭。空 `commands` 仍回退到新默认，而不是“全部放行”。
- 0.1.0 里 `commands` 只匹配顶层工具名；0.2 的选择器支持子命令/参数，旧值
  `["git"]` 仍等价于允许全部 git 子命令。回滚到 0.1.0 时，若新配置用了
  `commands: ["git diff"]` 这类选择器，旧版不会命中，需要改回 `["git", "grep", ...]`
  这类顶层工具名，并移除 `skip`。
- `pytest`、`npm test`、`npm run test` 新增受控支持；`npm test` 可能需要插件
  手动加前缀才能进入 RTK。受保护命令只允许简单单条命令，复合命令行为与旧版
  可能不同（整条不改写）。
- 升级后先确认 `~/.dsh/rtk/off` 不存在，再运行一次 `grep`/测试命令；查看
  `rewrites.jsonl` 是否含注入参数、`guards.jsonl` 是否有对应记录，
  `applied.json` 是否显示预期配置。

**回滚。** 临时旁路用 `~/.dsh/rtk/off`、`DSH_RTK=off` 或 `enabled: false`。
完整回滚到 0.1.0：把插件代码切回升级前基线提交（main 上的 `9786d82`，即
0.1.0），然后重新加载 DSH 的 profile/插件（HMR 或重启 DSH）：

```sh
git -C <插件目录> checkout 9786d82   # 0.1.0 基线；执行前先保存本地改动
```

回滚代码不会删除 `rewrites.jsonl` / `guards.jsonl` 等日志，可按需保留或归档；
若 0.2 配置里用了新选择器，按上面说明改回 0.1.0 的顶层工具白名单。`rtk gain`
和本机 recall 缓存不由插件清理。

## 限制与已知风险

- 聊天历史、工具卡片与普通审计日志仍显示模型发出的原命令；只有
  `rewrites.jsonl` 记录替换后的命令（`guards.jsonl` 的 `effective` 也记录）。
  0.3 的受保护 grep 在成功 recall 后模型读到的是折叠摘要 + recall 句柄（见 P0
  第 4 步）；`pytest` / `npm test` 与 grep recall 失败后的重跑仍返回完整文本。
- 只覆盖经过 `ctx.shell.execute` 的执行，持久终端（PTY）不覆盖。
- 多行脚本、命令替换 `$()`、反引号、未转义且不在引号内的 `$'...'`/`$"..."`、
  `${...}`、`$[...]`、`$((...))`、未引用括号/子 shell/进程替换、`[[`/`]]`、
  长度超过 4096 的命令、已经是 `rtk` 的命令不会进入改写；`acceptRewrite`
  还会拒绝任何非纯插入或未识别的 rtk 包装（显式例外见 P0 的 grep 注入与 P3
  的 `python -m pytest`）。
- 受保护命令在后台没有增量 stdout 流式交付（要等结束与恢复/回退判定；grep 的
  stderr 也暂缓到判定完成）；大输出会占用内存，recall 结果上限 32 MiB。
  非受保护命令仍可能被 RTK 截断且不会自动恢复；显式 `--max`/`--max-len` 的
  grep 也一样。
- 恢复依赖本机 rtk recall 缓存与 hash 有效；失败路径见 P0。受保护 grep 在
  recall 失败时最多重跑一次原命令（`result()` 与 DSH jobs/`observed` 路径都
  适用）；重跑失败则保留原 RTK 输出/退出码。`pytest` 自身及非受保护命令的
  截断提示不处理。
- grep 折叠是有损摘要：重复组内逐行关联、非首末行的精确时间戳、高基数 token
  的具体值（除首末锚点外）不直接显示。需要精确行或跨字段关联时，用折叠输出
  末尾的 `rtk recall <hash> --full` / `--grep` / `--from` / `--lines` 下钻；
  recall 缓存失效时无法还原折叠掉的内容。
- 插件不发起网络请求；日志只记录命令与恢复元数据，不记录命令输出正文。
  rtk 自身的遥测、缓存和 `rtk gain` 属于 rtk 的行为，不是本插件的承诺。
- 改写计划在宿主进程内缓存（最多 256 条，键含策略指纹与命令）；rtk 规则变化
  可能需要重载宿主或改用不同命令，配置变化需要重新加载插件才会生效。

## License

MIT。上游插件 © 2026 ismoss；见 `LICENSE`。
