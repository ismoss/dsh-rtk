/**
 * 0.2 安全策略下的真实 rtk 改写回归用例（需要本机 rtk）。
 * 跑法：node test/rewrite.test.mjs
 */
import assert from "node:assert/strict";
import {
	DEFAULT_COMMANDS,
	DEFAULT_SKIP,
	acceptRewrite,
	isPrefixInsertion,
	normalizeConfig,
	rewriteCommand,
	rewritePlan,
} from "../lib/index.js";

const config = {
	enabled: true,
	rtk: process.platform === "win32" ? "rtk.exe" : "rtk",
	commands: DEFAULT_COMMANDS,
	skip: DEFAULT_SKIP,
	timeoutMs: 5000,
	log: false,
	debug: false,
};

const cases = [
	// [原始命令, 期望结果, 说明]
	[
		"grep -n INFO logs/build.log",
		"rtk grep --max-len 100000 --max 100000 -n INFO logs/build.log",
		"grep 注入 RTK 安全参数后改写",
	],
	[
		"grep --max 50 -n INFO logs/build.log",
		"rtk grep --max 50 -n INFO logs/build.log",
		"显式 --max 不注入、不改参数",
	],
	[
		"grep --max-len 12 -n INFO logs/build.log",
		"rtk grep --max-len 12 -n INFO logs/build.log",
		"显式 --max-len 不注入、不改参数",
	],
	[
		'grep -n "a|b" logs/build.log',
		'rtk grep --max-len 100000 --max 100000 -n "a|b" logs/build.log',
		"引号内管道不算复合命令",
	],
	[
		"grep -n a\\|b file",
		"rtk grep --max-len 100000 --max 100000 -n a\\|b file",
		"反斜杠转义的管道是参数内容",
	],
	[
		"grep -n a\\;b file",
		"rtk grep --max-len 100000 --max 100000 -n a\\;b file",
		"反斜杠转义的分号不是命令分隔符",
	],
	[
		'grep -n "a\\"b|c" file',
		'rtk grep --max-len 100000 --max 100000 -n "a\\"b|c" file',
		"双引号内转义引号不提前闭合引号",
	],
	[
		"git diff a\\|b",
		"rtk git diff a\\|b",
		"git diff 的转义参数原样保留",
	],
	[
		"grep -n '$' file",
		"rtk grep --max-len 100000 --max 100000 -n '$' file",
		"单引号内字面美元符不是 ANSI-C 引号",
	],
	[
		"grep -n $'a|b' file",
		"grep -n $'a|b' file",
		"ANSI-C 引号命令保守不改写",
	],
	[
		'grep -n $"a|b" file',
		'grep -n $"a|b" file',
		"localization 引号命令保守不改写",
	],
	[
		"git diff $'a\\'|git diff '",
		"git diff $'a\\'|git diff '",
		"ANSI-C 引号内管道不当作分段",
	],
	[
		"npm test $'a'",
		"npm test $'a'",
		"ANSI-C 引号的 npm test 不手动前缀",
	],
	[
		"git diff ${x:-git diff;git diff }",
		"git diff ${x:-git diff;git diff }",
		"参数展开内分号不误当命令分段",
	],
	[
		"git diff ${x:-git diff|git diff }",
		"git diff ${x:-git diff|git diff }",
		"参数展开内管道不误当分段",
	],
	[
		"git diff $((1|2))",
		"git diff $((1|2))",
		"未建模算术展开保守不改写",
	],
	[
		"git diff $[1|2]",
		"git diff $[1|2]",
		"旧式算术展开保守不改写",
	],
	[
		"grep -n ${x:-a|b} file",
		"grep -n ${x:-a|b} file",
		"grep 参数展开保守不改写",
	],
	[
		"npm test ${x:-a}",
		"npm test ${x:-a}",
		"参数展开的 npm test 不手动前缀",
	],
	[
		"git diff <(git diff)",
		"git diff <(git diff)",
		"进程替换保守不改写",
	],
	[
		"git diff && [[ git diff && git diff ]]",
		"git diff && [[ git diff && git diff ]]",
		"条件表达式 [[ ]] 内不插入 rtk",
	],
	[
		'git diff "${x:-a|b}"',
		'rtk git diff "${x:-a|b}"',
		"双引号内参数展开保留合法改写",
	],
	[
		"git diff '${x:-a|b}' file",
		"rtk git diff '${x:-a|b}' file",
		"单引号内参数展开保留合法改写",
	],
	[
		"grep -n $VAR file",
		"rtk grep --max-len 100000 --max 100000 -n $VAR file",
		"普通 $VAR 保留合法改写",
	],
	[
		"grep -n \\${x:-a} file",
		"rtk grep --max-len 100000 --max 100000 -n \\${x:-a} file",
		"转义后的展开保留合法改写",
	],
	[
		"grep -n INFO logs/build.log && echo done",
		"grep -n INFO logs/build.log && echo done",
		"含受保护 grep 的复合命令整条不改写",
	],
	["git diff", "rtk git diff", "默认保留 git diff"],
	["git diff --stat", "git diff --stat", "默认跳过 git diff --stat"],
	["git diff --stat=80", "git diff --stat=80", "带 = 宽度的 --stat 仍跳过"],
	["git diff --cached --stat", "git diff --cached --stat", "参数顺序变化仍跳过"],
	["git -C . diff --stat", "git -C . diff --stat", "git -C 规范化后仍跳过 --stat"],
	["git -C . diff", "rtk git -C . diff", "git -C 不影响 git diff 允许"],
	["git -C . diff --cached --stat", "git -C . diff --cached --stat", "git -C 多参数仍跳过"],
	["git --no-pager diff", "rtk git --no-pager diff", "--no-pager 前缀不丢失"],
	["git -c core.pager=cat diff", "rtk git -c core.pager=cat diff", "-c 全局选项不丢失"],
	["git status", "git status", "默认跳过 git status"],
	["git status --short", "git status --short", "默认跳过 git status --short"],
	["git log -6 --oneline", "git log -6 --oneline", "默认跳过 git log"],
	["git show --stat HEAD", "git show --stat HEAD", "默认跳过 git show"],
	["GIT_OPTIONAL_LOCKS=0 git log", "GIT_OPTIONAL_LOCKS=0 git log", "环境变量前缀的 git log 仍跳过"],
	["FOO=bar git log", "FOO=bar git log", "普通环境变量前缀的 git log 仍跳过"],
	["FOO=bar git diff", "FOO=bar rtk git diff", "环境变量前缀的 git diff 允许"],
	["pytest -q", "rtk pytest -q", "pytest 进入受控允许集"],
	["pytest -q | tail -5", "pytest -q | tail -5", "受保护 pytest 在复合命令中不改写"],
	["npm test", "rtk npm test", "npm test 手动前缀改写"],
	["npm test -- --runInBand", "rtk npm test -- --runInBand", "npm test 带参数仍手动前缀"],
	["A=1 npm test -- --runInBand", "A=1 rtk npm test -- --runInBand", "环境变量前缀的 npm test 仍手动前缀"],
	["npm run test", "rtk npm run test", "npm run test 由 rtk 提案"],
	["npm run test -- --watch=false", "rtk npm run test -- --watch=false", "npm run test 带参数"],
	["npm run lint test", "npm run lint test", "非 npm run test 形态不改写"],
	["ls -la", "ls -la", "ls 不在默认白名单"],
	["Get-ChildItem -Force", "Get-ChildItem -Force", "PowerShell cmdlet 不碰"],
	["echo hi", "echo hi", "rtk 没有 echo"],
	["rg -n foo src", "rg -n foo src", "rg 不在默认白名单"],
	['git commit -m "hello world"', 'git commit -m "hello world"', "git commit 默认 opt-in"],
	["curl -s https://example.com/a?b=c&d=e", "curl -s https://example.com/a?b=c&d=e", "curl 默认 opt-in"],
	["git status | Select-String foo", "git status | Select-String foo", "管道命令不改写"],
	["rtk git status", "rtk git status", "已是 rtk 命令，不重复包"],
	["git status\nls", "git status\nls", "多行脚本不碰"],
	["cd .; git diff", "cd .; rtk git diff", "非受保护复合段中的 git diff 仍可改写"],
	["cd .; git status", "cd .; git status", "默认跳过 git status（复合）"],
	["cd . && grep -n INFO logs/build.log", "cd . && grep -n INFO logs/build.log", "含 grep 的 && 复合不改写"],
];

let failed = 0;
for (const [input, expected, note] of cases) {
	const actual = await rewriteCommand(input, config, "");
	const accepted = Array.isArray(expected) ? expected : [expected];
	const ok = accepted.includes(actual);
	if (!ok) failed += 1;
	console.log(`${ok ? "PASS" : "FAIL"}  ${note}`);
	if (!ok) {
		console.log(`  in : ${JSON.stringify(input)}`);
		console.log(`  out: ${JSON.stringify(actual)}`);
		console.log(`  exp: ${accepted.map((item) => JSON.stringify(item)).join(" 或 ")}`);
	}
}

// 白名单/跳过闸门本身
assert.equal(acceptRewrite("rtk git diff", config.commands, "git diff", config.skip), true);
assert.equal(acceptRewrite("rtk git log -6", config.commands, "git log -6", config.skip), false);
assert.equal(acceptRewrite("rtk git diff --stat", config.commands, "git diff --stat", config.skip), false);
assert.equal(acceptRewrite("rtk grep -n INFO x", config.commands, "grep -n INFO x", config.skip), true);
assert.equal(acceptRewrite("rtk ls -la", config.commands, "ls -la", config.skip), false);
assert.equal(acceptRewrite("rtk git status", config.commands, "git status", config.skip), false);

// 0.1.0 的参数不变式/安全不变量继续成立
const invariantSamples = [
	"git diff",
	"git -C C:\\work\\demo status --porcelain",
	'git commit -m "fix: a b c"',
	"git log --oneline -n 5",
	'git log -n 1 --format="%H %s"',
	"git diff --stat HEAD~1",
	"git status 2>&1",
	"git -C C:\\work\\demo rev-parse --abbrev-ref HEAD; git -C C:\\work\\demo status",
	'rg -n --no-heading "dsh" docs',
	"curl -s https://example.com/a?b=c&d=e",
];
for (const cmd of invariantSamples) {
	const out = await rewriteCommand(cmd, config, "");
	if (out === cmd) continue;
	if (!isPrefixInsertion(cmd, out)) {
		if (!out.includes("--max-len 100000")) {
			failed += 1;
			console.log(`FAIL  改了参数: ${cmd} -> ${out}`);
		}
	}
}

const negatives = [
	["git status --porcelain", "rtk git status", "丢参数"],
	["git status", "rtk git status --short", "加参数"],
	['git commit -m "a b"', "rtk git commit -m a b", "拆开带空格的引号"],
	["git status", "rtk git status | more", "偷加管道"],
	["git reset --hard", "rtk git reset", "截断命令"],
	["git log", "rtk git log; rm -rf /tmp/x", "追加第二条命令"],
];
const positives = [
	["cd x;git status", "cd x; rtk git status", "压缩的复合命令"],
	["git status 2>&1", "rtk git status 2>&1", "重定向后缀"],
	["git log --grep rtk", "rtk git log --grep rtk", "参数里带 rtk"],
];
for (const [a, b, why] of negatives) {
	if (isPrefixInsertion(a, b) !== false) {
		failed += 1;
		console.log(`FAIL  应拒绝却接受: ${why}`);
	}
}
for (const [a, b, why] of positives) {
	if (isPrefixInsertion(a, b) !== true) {
		failed += 1;
		console.log(`FAIL  应接受却拒绝: ${why}`);
	}
}

// --- 0.2 配置归一化与 rewritePlan 契约 ---
const selectorTokens = (list) => list.map((selector) => selector.split(/\s+/));

const defaultConfig = normalizeConfig(undefined);
assert.deepEqual(defaultConfig.commands, selectorTokens(DEFAULT_COMMANDS));
assert.deepEqual(defaultConfig.skip, selectorTokens(DEFAULT_SKIP));
assert.equal(defaultConfig.enabled, true);
assert.equal(defaultConfig.timeoutMs, 2500);
assert.equal(defaultConfig.log, false);
assert.equal(defaultConfig.debug, false);

const explicitConfig = normalizeConfig({
	enabled: false,
	rtk: "/custom/rtk",
	commands: ["git"],
	timeoutMs: 1234,
	log: true,
	debug: true,
});
assert.equal(explicitConfig.enabled, false);
assert.equal(explicitConfig.rtk, "/custom/rtk");
assert.equal(explicitConfig.timeoutMs, 1234);
assert.equal(explicitConfig.log, true);
assert.equal(explicitConfig.debug, true);
assert.deepEqual(explicitConfig.commands, [["git"]]);
assert.deepEqual(explicitConfig.skip, selectorTokens(DEFAULT_SKIP), "缺省 skip 使用默认");
assert.equal(acceptRewrite("rtk git commit -m hi", explicitConfig.commands, "git commit -m hi", explicitConfig.skip), true);
assert.equal(acceptRewrite("rtk git log -6", explicitConfig.commands, "git log -6", explicitConfig.skip), false);

const noSkipConfig = normalizeConfig({ commands: ["git"], skip: [] });
assert.deepEqual(noSkipConfig.skip, []);
assert.equal(acceptRewrite("rtk git log -6", noSkipConfig.commands, "git log -6", noSkipConfig.skip), true);
assert.deepEqual(normalizeConfig({ commands: [] }).commands, selectorTokens(DEFAULT_COMMANDS));
assert.deepEqual(normalizeConfig({ commands: new Set(["git"]) }).commands, [["git"]]);

const planConfig = normalizeConfig({ log: false, timeoutMs: 5000 });

const grepPlan = await rewritePlan("grep -n INFO logs/build.log", planConfig, "");
assert.equal(grepPlan.command, "rtk grep --max-len 100000 --max 100000 -n INFO logs/build.log");
assert.equal(grepPlan.original, "grep -n INFO logs/build.log");
assert.equal(grepPlan.candidate, "rtk grep -n INFO logs/build.log");
assert.equal(grepPlan.guarded, true);
assert.equal(grepPlan.grep, true);
assert.equal(grepPlan.reason, "rtk");

const maxPlan = await rewritePlan("grep --max 50 -n INFO logs/build.log", planConfig, "");
assert.equal(maxPlan.command, "rtk grep --max 50 -n INFO logs/build.log");
assert.equal(maxPlan.guarded, false, "显式 --max 不自动恢复");
assert.equal(maxPlan.grep, true);
assert.equal(maxPlan.candidate, "rtk grep --max 50 -n INFO logs/build.log");

const pytestPlan = await rewritePlan("pytest -q", planConfig, "");
assert.equal(pytestPlan.command, "rtk pytest -q");
assert.equal(pytestPlan.guarded, true);
assert.equal(pytestPlan.grep, false);

const pythonPytestPlan = await rewritePlan("python -m pytest -q", planConfig, "");
assert.equal(pythonPytestPlan.command, "rtk pytest -q");
assert.equal(pythonPytestPlan.guarded, true);
assert.equal(pythonPytestPlan.grep, false);
assert.equal(pythonPytestPlan.reason, "rtk");

const python3PytestPlan = await rewritePlan("python3 -m pytest -q", planConfig, "");
assert.equal(python3PytestPlan.command, "rtk pytest -q");
assert.equal(python3PytestPlan.guarded, true);
assert.equal(python3PytestPlan.grep, false);
assert.equal(python3PytestPlan.reason, "rtk");

const npmTestPlan = await rewritePlan("npm test", planConfig, "");
assert.equal(npmTestPlan.command, "rtk npm test");
assert.equal(npmTestPlan.candidate, "rtk npm test");
assert.equal(npmTestPlan.guarded, true);
assert.equal(npmTestPlan.grep, false);
assert.equal(npmTestPlan.reason, "manual-test");

const npmRunTestPlan = await rewritePlan("npm run test -- --watch=false", planConfig, "");
assert.equal(npmRunTestPlan.command, "rtk npm run test -- --watch=false");
assert.equal(npmRunTestPlan.guarded, true);
assert.equal(npmRunTestPlan.reason, "rtk");

const gitDiffPlan = await rewritePlan("git diff", planConfig, "");
assert.equal(gitDiffPlan.command, "rtk git diff");
assert.equal(gitDiffPlan.guarded, false);
assert.equal(gitDiffPlan.grep, false);
assert.equal(gitDiffPlan.reason, "rtk");

const diffStatPlan = await rewritePlan("git diff --stat", planConfig, "");
assert.equal(diffStatPlan.command, "git diff --stat");
assert.equal(diffStatPlan.candidate, "rtk git diff --stat");
assert.equal(diffStatPlan.guarded, false);
assert.equal(diffStatPlan.reason, "rejected");

const lintTestPlan = await rewritePlan("npm run lint test", planConfig, "");
assert.equal(lintTestPlan.command, "npm run lint test");
assert.equal(lintTestPlan.candidate, "rtk lint test");
assert.equal(lintTestPlan.guarded, false);
assert.equal(lintTestPlan.reason, "rejected");

const compoundGrepPlan = await rewritePlan("cd . && grep -n INFO logs/build.log", planConfig, "");
assert.equal(compoundGrepPlan.command, "cd . && grep -n INFO logs/build.log");
assert.equal(compoundGrepPlan.guarded, false);
assert.equal(compoundGrepPlan.reason, "rejected");

const lsPlan = await rewritePlan("ls -la", planConfig, "");
assert.equal(lsPlan.command, "ls -la");
assert.equal(lsPlan.candidate, "rtk ls -la");
assert.equal(lsPlan.guarded, false);
assert.equal(lsPlan.reason, "rejected");

const rtkPlan = await rewritePlan("rtk git status", planConfig, "");
assert.equal(rtkPlan.command, "rtk git status");
assert.equal(rtkPlan.guarded, false);
assert.equal(rtkPlan.reason, "not-rewritable");

const ansiGrepPlan = await rewritePlan("grep -n $'a|b' file", planConfig, "");
assert.equal(ansiGrepPlan.command, "grep -n $'a|b' file");
assert.equal(ansiGrepPlan.candidate, "rtk grep -n $'a|b' file");
assert.equal(ansiGrepPlan.guarded, false);
assert.equal(ansiGrepPlan.reason, "rejected");

const localizationGrepPlan = await rewritePlan('grep -n $"a|b" file', planConfig, "");
assert.equal(localizationGrepPlan.command, 'grep -n $"a|b" file');
assert.equal(localizationGrepPlan.candidate, 'rtk grep -n $"a|b" file');
assert.equal(localizationGrepPlan.guarded, false);
assert.equal(localizationGrepPlan.reason, "rejected");

const ansiNpmPlan = await rewritePlan("npm test $'a'", planConfig, "");
assert.equal(ansiNpmPlan.command, "npm test $'a'");
assert.equal(ansiNpmPlan.candidate, undefined);
assert.equal(ansiNpmPlan.guarded, false);
assert.equal(ansiNpmPlan.reason, "no-candidate");

const ansiGitPlan = await rewritePlan("git diff $'a\\'|git diff '", planConfig, "");
assert.equal(ansiGitPlan.command, "git diff $'a\\'|git diff '");
assert.equal(ansiGitPlan.guarded, false);

const paramPlan = await rewritePlan("git diff ${x:-git diff;git diff }", planConfig, "");
assert.equal(paramPlan.command, "git diff ${x:-git diff;git diff }");
assert.equal(paramPlan.candidate, "rtk git diff ${x:-git diff;rtk git diff }");
assert.equal(paramPlan.guarded, false);
assert.equal(paramPlan.reason, "rejected");

const paramPipePlan = await rewritePlan("git diff ${x:-git diff|git diff }", planConfig, "");
assert.equal(paramPipePlan.command, "git diff ${x:-git diff|git diff }");
assert.equal(paramPipePlan.guarded, false);

const grepParamPlan = await rewritePlan("grep -n ${x:-a|b} file", planConfig, "");
assert.equal(grepParamPlan.command, "grep -n ${x:-a|b} file");
assert.equal(grepParamPlan.guarded, false);
assert.equal(grepParamPlan.reason, "no-candidate");

const npmParamPlan = await rewritePlan("npm test ${x:-a}", planConfig, "");
assert.equal(npmParamPlan.command, "npm test ${x:-a}");
assert.equal(npmParamPlan.candidate, undefined);
assert.equal(npmParamPlan.guarded, false);
assert.equal(npmParamPlan.reason, "no-candidate");

const arithParamPlan = await rewritePlan("git diff $[1|2]", planConfig, "");
assert.equal(arithParamPlan.command, "git diff $[1|2]");
assert.equal(arithParamPlan.guarded, false);
assert.equal(arithParamPlan.reason, "no-candidate");

const conditionalPlan = await rewritePlan("git diff && [[ git diff && git diff ]]", planConfig, "");
assert.equal(conditionalPlan.command, "git diff && [[ git diff && git diff ]]");
assert.equal(conditionalPlan.candidate, "rtk git diff && [[ git diff && rtk git diff ]]");
assert.equal(conditionalPlan.guarded, false);
assert.equal(conditionalPlan.reason, "rejected");

// 第二次调用命中缓存时结果一致，rewriteCommand 仍返回最终命令字符串。
const cachedPlan = await rewritePlan("grep -n INFO logs/build.log", planConfig, "");
assert.deepEqual(cachedPlan, grepPlan);
assert.equal(await rewriteCommand("grep -n INFO logs/build.log", planConfig, ""), grepPlan.command);

console.log(failed === 0 ? "\nall rewrite cases passed" : `\n${failed} case(s) failed`);
process.exit(failed === 0 ? 0 : 1);
