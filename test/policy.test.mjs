/**
 * 0.2 安全策略的纯逻辑测试。
 * 跑法：node test/policy.test.mjs
 */
import assert from "node:assert/strict";
import {
	DEFAULT_COMMANDS,
	DEFAULT_SKIP,
	acceptRewrite,
	compileSelectors,
	injectGrepSafeFlags,
	isPrefixInsertion,
	isSimpleCommand,
	manualTestRewrite,
	normalizeRtkSegment,
	stripInjectedGrepFlags,
	tokenize,
} from "../lib/policy.js";

let failed = 0;
function test(name, fn) {
	try {
		fn();
		console.log(`PASS  ${name}`);
	} catch (error) {
		failed += 1;
		console.log(`FAIL  ${name}`);
		console.log(String(error?.stack ?? error).split("\n").slice(0, 8).join("\n"));
	}
}

test("默认 commands 收紧为安全子集", () => {
	assert.deepEqual(DEFAULT_COMMANDS, ["grep", "git diff", "pytest", "npm test", "npm run test"]);
});

test("默认 skip 覆盖已知零收益/负收益形态", () => {
	assert.deepEqual(DEFAULT_SKIP, ["git status", "git log", "git show", "git diff --stat", "diff"]);
});

test("tokenize 保留引号并按运算符切分（兼容旧 tokens）", () => {
	assert.deepEqual(tokenize('grep -E "a|b" file && git diff'), ["grep", "-E", '"a|b"', "file", "&&", "git", "diff"]);
	assert.deepEqual(tokenize("cd .;git diff"), ["cd", ".", ";", "git", "diff"]);
});

test("compileSelectors 接受字符串数组、Set 与已编译数组", () => {
	assert.deepEqual(compileSelectors(["Git Diff"]), [["git", "diff"]]);
	assert.deepEqual(compileSelectors(new Set(["npm run test"])), [["npm", "run", "test"]]);
	assert.deepEqual(compileSelectors([["git", "diff"]]), [["git", "diff"]]);
});

test("isSimpleCommand: 引号/转义内的元字符不算复合", () => {
	assert.equal(isSimpleCommand("grep -n INFO logs/build.log"), true);
	assert.equal(isSimpleCommand('grep -E "a|b" logs/build.log'), true);
	assert.equal(isSimpleCommand("grep -n 'a;b' logs/build.log"), true);
	assert.equal(isSimpleCommand("grep -n a\\|b logs/build.log"), true);
	assert.equal(isSimpleCommand("FOO=bar grep -n INFO logs/build.log"), true);
	assert.equal(isSimpleCommand("git -C . diff --cached --stat"), true);
});

test("isSimpleCommand: 拒绝管道/逻辑/后台/重定向/命令替换/分组", () => {
	for (const command of [
		"grep -n INFO logs/build.log | head",
		"grep -n INFO logs/build.log && echo done",
		"grep -n INFO logs/build.log || true",
		"grep -n INFO logs/build.log; ls",
		"grep -n INFO logs/build.log &",
		"grep -n INFO logs/build.log > out.txt",
		"grep -n INFO logs/build.log < in.txt",
		"grep -n INFO logs/build.log 2>&1",
		"grep -n $(printf INFO) logs/build.log",
		"grep -n `printf INFO` logs/build.log",
		"grep -n INFO logs/build.log\necho done",
		"(grep -n INFO logs/build.log)",
	]) {
		assert.equal(isSimpleCommand(command), false, command);
	}
});

test("normalizeRtkSegment: 普通 rtk 段", () => {
	assert.deepEqual(normalizeRtkSegment("rtk grep -n INFO file"), {
		tool: "grep",
		tokens: ["grep", "-n", "INFO", "file"],
	});
});

test("normalizeRtkSegment: git 全局选项不改变规范子命令", () => {
	assert.deepEqual(normalizeRtkSegment("rtk git -C path log -6 --oneline"), {
		tool: "git",
		tokens: ["git", "log", "-6", "--oneline"],
	});
	assert.deepEqual(normalizeRtkSegment("rtk git --no-pager -C . diff --cached --stat"), {
		tool: "git",
		tokens: ["git", "diff", "--cached", "--stat"],
	});
	assert.deepEqual(normalizeRtkSegment("rtk git -c core.pager=cat diff"), {
		tool: "git",
		tokens: ["git", "diff"],
	});
});

test("normalizeRtkSegment: 环境变量/command/env 前缀也会被识别", () => {
	assert.deepEqual(normalizeRtkSegment("GIT_OPTIONAL_LOCKS=0 rtk git log -6"), {
		tool: "git",
		tokens: ["git", "log", "-6"],
	});
	assert.deepEqual(normalizeRtkSegment("A=1 B=2 rtk git diff"), {
		tool: "git",
		tokens: ["git", "diff"],
	});
	assert.deepEqual(normalizeRtkSegment("env FOO=bar rtk grep -n INFO file"), {
		tool: "grep",
		tokens: ["grep", "-n", "INFO", "file"],
	});
	assert.deepEqual(normalizeRtkSegment("env -i FOO=bar rtk git diff"), {
		tool: "git",
		tokens: ["git", "diff"],
	});
	assert.deepEqual(normalizeRtkSegment("command rtk git diff --stat"), {
		tool: "git",
		tokens: ["git", "diff", "--stat"],
	});
	assert.deepEqual(normalizeRtkSegment("exec rtk git log"), {
		tool: "git",
		tokens: ["git", "log"],
	});
});

test("normalizeRtkSegment: 非 rtk 段返回 null", () => {
	assert.equal(normalizeRtkSegment("git -C path diff --stat"), null);
	assert.equal(normalizeRtkSegment("echo rtk"), null);
	assert.equal(normalizeRtkSegment("rtk"), null);
});

const commands = compileSelectors(DEFAULT_COMMANDS);
const skip = compileSelectors(DEFAULT_SKIP);

test("默认允许: grep / git diff / pytest / npm test / npm run test", () => {
	assert.equal(acceptRewrite("rtk grep -n INFO logs/build.log", commands, "grep -n INFO logs/build.log", skip), true);
	assert.equal(acceptRewrite("rtk git diff", commands, "git diff", skip), true);
	assert.equal(acceptRewrite("rtk git -C . diff", commands, "git -C . diff", skip), true);
	assert.equal(acceptRewrite("rtk git --no-pager diff", commands, "git --no-pager diff", skip), true);
	assert.equal(acceptRewrite("rtk git -c core.pager=cat diff", commands, "git -c core.pager=cat diff", skip), true);
	assert.equal(acceptRewrite("rtk pytest -q", commands, "pytest -q", skip), true);
	assert.equal(acceptRewrite("rtk npm test", commands, "npm test", skip), true);
	assert.equal(acceptRewrite("rtk npm run test", commands, "npm run test", skip), true);
	assert.equal(acceptRewrite("rtk npm run test -- --watch=false", commands, "npm run test -- --watch=false", skip), true);
});

test("python -m pytest 窄例外: 仅精确替换为 rtk pytest", () => {
	const positives = [
		["python -m pytest -q", "rtk pytest -q"],
		["python3 -m pytest -q", "rtk pytest -q"],
		['python3 -m pytest tests -k "not slow"', 'rtk pytest tests -k "not slow"'],
		["PYTHONPATH=. python -m pytest -q", "PYTHONPATH=. rtk pytest -q"],
		["FOO=1 python -m pytest", "FOO=1 rtk pytest"],
		["env FOO=bar python -m pytest -q", "env FOO=bar rtk pytest -q"],
		["command python -m pytest -q", "command rtk pytest -q"],
		["exec python -m pytest -q", "exec rtk pytest -q"],
	];
	for (const [original, candidate] of positives) {
		assert.equal(acceptRewrite(candidate, commands, original, skip), true, `${original} -> ${candidate}`);
	}
	// 纯插入不变量本身不放宽。
	assert.equal(isPrefixInsertion("python -m pytest -q", "rtk pytest -q"), false);

	const withoutPytest = compileSelectors(DEFAULT_COMMANDS.filter((selector) => selector !== "pytest"));
	const negatives = [
		["python -m pytest -q", "rtk pytest"],
		["python -m pytest -q -x", "rtk pytest -q"],
		["python -m pytest -q", "rtk pytest -x"],
		["python -m pytest -q", "rtk pytest -q -x"],
		["python -m pytest -q", "rtk pytest -q -q"],
		["python -m unittest", "rtk pytest -q"],
		["python -m unittest", "rtk unittest"],
		["python3.12 -m pytest -q", "rtk pytest -q"],
		["/usr/bin/python3 -m pytest -q", "rtk pytest -q"],
		["python -X dev -m pytest -q", "rtk pytest -q"],
		["py.test -q", "rtk pytest -q"],
		["uv run pytest -q", "uv run rtk pytest -q"],
		["uv run pytest -q", "rtk pytest -q"],
		["poetry run pytest -q", "poetry run rtk pytest -q"],
		["poetry run pytest -q", "rtk pytest -q"],
		["python -m pytest -q && echo x", "rtk pytest -q && echo x"],
		["python -m pytest -q | tail -5", "rtk pytest -q | tail -5"],
		["python -m pytest -q", "rtk pytest -q > out.txt"],
		["python -m pytest -q", "rtk rtk pytest -q"],
		["python -m pytest -q", "rtk pytest rtk -q"],
		["python -m pytest -q", "rtk pytest --max-len 100000 --max 100000 -q"],
		['python -m pytest tests -k "not slow"', 'rtk pytest tests -k "not fast"'],
		['python -m pytest tests -k "not slow"', "rtk pytest tests -k 'not slow'"],
		["env FOO=bar python -m pytest -q", "env FOO=baz rtk pytest -q"],
		["command python -m pytest -q", "command -p rtk pytest -q"],
		["'python' -m pytest -q", "rtk pytest -q"],
	];
	for (const [original, candidate] of negatives) {
		assert.equal(acceptRewrite(candidate, commands, original, skip), false, `${original} -> ${candidate}`);
	}
	assert.equal(acceptRewrite("rtk pytest -q", withoutPytest, "python -m pytest -q", skip), false);
});

test("默认 skip 优先于 commands，包括参数顺序与 git -C", () => {
	for (const [rewritten, original] of [
		["rtk git status --short", "git status --short"],
		["rtk git log -6 --oneline", "git log -6 --oneline"],
		["rtk git show --stat HEAD", "git show --stat HEAD"],
		["rtk git diff --stat", "git diff --stat"],
		["rtk git diff --cached --stat", "git diff --cached --stat"],
		["rtk git diff --stat --cached", "git diff --stat --cached"],
		["rtk git diff --stat=80", "git diff --stat=80"],
		["rtk git -C path diff --cached --stat", "git -C path diff --cached --stat"],
		["rtk git --no-pager diff --stat", "git --no-pager diff --stat"],
		["rtk diff README.md package.json", "diff README.md package.json"],
	]) {
		assert.equal(acceptRewrite(rewritten, compileSelectors(["git", "diff"]), original, skip), false, rewritten);
	}
});

test("skip: [] 可以显式解除默认跳过", () => {
	assert.equal(acceptRewrite("rtk git log -6", compileSelectors(["git"]), "git log -6", []), true);
	assert.equal(acceptRewrite("rtk git status --short", compileSelectors(["git"]), "git status --short", []), true);
});

test("缺省 skip 参数按默认 skip 处理", () => {
	assert.equal(acceptRewrite("rtk git log -6", compileSelectors(["git"]), "git log -6"), false);
	assert.equal(acceptRewrite("rtk git diff", compileSelectors(["git"]), "git diff"), true);
});

test("旧式显式 commands: [git] 仍兼容（默认 skip 生效）", () => {
	const gitOnly = compileSelectors(["git"]);
	assert.equal(acceptRewrite("rtk git commit -m hi", gitOnly, "git commit -m hi", skip), true);
	assert.equal(acceptRewrite("rtk git status", gitOnly, "git status", skip), false);
	assert.equal(acceptRewrite("rtk ls -la", gitOnly, "ls -la", skip), false);
});

test("环境变量/command/env 前缀的 skip 绕过被关闭", () => {
	assert.equal(acceptRewrite("GIT_OPTIONAL_LOCKS=0 rtk git log -6", compileSelectors(["git"]), "GIT_OPTIONAL_LOCKS=0 git log -6", skip), false);
	assert.equal(acceptRewrite("env FOO=bar rtk git log -6", compileSelectors(["git"]), "env FOO=bar git log -6", skip), false);
	assert.equal(acceptRewrite("command rtk git log -6", compileSelectors(["git"]), "command git log -6", skip), false);
	assert.equal(acceptRewrite("A=1 rtk git diff", commands, "A=1 git diff", skip), true);
	assert.equal(acceptRewrite("FOO=bar rtk grep -n INFO file", commands, "FOO=bar grep -n INFO file", skip), true);
});

test("复合命令中的受保护段整条拒绝", () => {
	assert.equal(
		acceptRewrite("cd . && rtk grep -n INFO logs/build.log", commands, "cd . && grep -n INFO logs/build.log", skip),
		false,
	);
	assert.equal(
		acceptRewrite("rtk grep -n INFO logs/build.log | head", commands, "grep -n INFO logs/build.log | head", skip),
		false,
	);
	assert.equal(
		acceptRewrite("rtk pytest -q; echo done", commands, "pytest -q; echo done", skip),
		false,
	);
	assert.equal(
		acceptRewrite("cd . && rtk npm run test", commands, "cd . && npm run test", skip),
		false,
	);
});

test("非受保护的 git diff 复合段仍按白名单接受", () => {
	assert.equal(acceptRewrite("cd . && rtk git diff", commands, "cd . && git diff", skip), true);
	assert.equal(acceptRewrite("cd .; rtk git diff", commands, "cd .; git diff", skip), true);
});

test("严格 token 不变量：任何增删改参数都拒绝", () => {
	const c = compileSelectors(["git diff", "git"]);
	assert.equal(acceptRewrite("rtk git diff --name-only", c, "git diff", skip), false);
	assert.equal(acceptRewrite("rtk git diff", c, "git diff --stat", []), false);
	assert.equal(acceptRewrite("rtk git diff --stat", c, "git diff", []), false);
	assert.equal(acceptRewrite("rtk git diff; rm -rf /tmp/x", c, "git diff", skip), false);
	assert.equal(acceptRewrite("rtk git diff", c, "git -C . diff", skip), false);
	assert.equal(isPrefixInsertion("git log --grep rtk", "rtk git log --grep rtk"), true);
});

test("F1: 只允许命令位置单次插入 rtk，拒绝额外 rtk 参数/重复插入", () => {
	// 审查阻断复现：在参数位置或末尾多加的 rtk/rtk.exe 不是前缀插入。
	assert.equal(isPrefixInsertion("git diff", "rtk git diff rtk"), false);
	assert.equal(isPrefixInsertion("git diff", "rtk git diff rtk.exe"), false);
	assert.equal(isPrefixInsertion("git diff", "rtk rtk git diff"), false);
	assert.equal(isPrefixInsertion("git diff", "git rtk diff"), false);
	assert.equal(isPrefixInsertion("git diff", "git diff rtk"), false);
	assert.equal(isPrefixInsertion("git diff", "git diff rtk.exe"), false);
	assert.equal(isPrefixInsertion("grep -n INFO file", "rtk grep rtk -n INFO file"), false);
	assert.equal(isPrefixInsertion("pytest -q", "rtk pytest rtk -q"), false);
	assert.equal(isPrefixInsertion("npm test", "rtk npm test rtk"), false);
	assert.equal(isPrefixInsertion("git diff", 'rtk git diff "rtk"'), false);
	assert.equal(isPrefixInsertion("git diff", "rtk git diff 'rtk'"), false);
	assert.equal(isPrefixInsertion("git diff", "rtk.exe git diff rtk.exe"), false);
	// 已带 rtk 的原命令不能再插入第二个。
	assert.equal(isPrefixInsertion("rtk git diff", "rtk rtk git diff"), false);
	assert.equal(isPrefixInsertion("rtk git diff", "rtk git diff rtk"), false);
	assert.equal(isPrefixInsertion("rtk git diff", "rtk git diff"), true);
});

test("F1: 合法前缀插入（环境变量/包装器/复合段/原有 rtk 参数）仍接受", () => {
	assert.equal(isPrefixInsertion("git diff", "rtk git diff"), true);
	assert.equal(isPrefixInsertion("git diff", "rtk.exe git diff"), true);
	assert.equal(isPrefixInsertion("git log --grep rtk", "rtk git log --grep rtk"), true);
	assert.equal(isPrefixInsertion("grep rtk file", "rtk grep rtk file"), true);
	assert.equal(isPrefixInsertion("git diff rtk", "rtk git diff rtk"), true);
	assert.equal(isPrefixInsertion('grep -n "rtk grep" file', 'rtk grep -n "rtk grep" file'), true);
	assert.equal(isPrefixInsertion("A=1 npm test", "A=1 rtk npm test"), true);
	assert.equal(isPrefixInsertion("A=1 B=2 git diff", "A=1 B=2 rtk git diff"), true);
	assert.equal(isPrefixInsertion("FOO=bar grep -n INFO file", "FOO=bar rtk grep -n INFO file"), true);
	assert.equal(isPrefixInsertion("env FOO=bar git log", "env FOO=bar rtk git log"), true);
	assert.equal(isPrefixInsertion("command git log", "command rtk git log"), true);
	assert.equal(isPrefixInsertion("exec -a x git log", "exec -a x rtk git log"), true);
	assert.equal(isPrefixInsertion("cd .; git diff", "cd .; rtk git diff"), true);
	assert.equal(isPrefixInsertion("cd . && git diff", "cd . && rtk git diff"), true);
	assert.equal(isPrefixInsertion("git diff; git diff", "rtk git diff; rtk git diff"), true);
	assert.equal(isPrefixInsertion("git status 2>&1", "rtk git status 2>&1"), true);
	assert.equal(isPrefixInsertion("curl -s https://example.com/a?b=c&d=e", "rtk curl -s https://example.com/a?b=c&d=e"), true);
	// 操作符不能被偷改。
	assert.equal(isPrefixInsertion("git diff && echo ok", "rtk git diff; echo ok"), false);
	// 每个原始段至多在其命令位置插入一次；是否允许改写仍由 acceptRewrite 的白名单决定。
	assert.equal(isPrefixInsertion("git diff && echo ok", "rtk git diff && rtk echo ok"), true);
});

test("F1: acceptRewrite 拒绝额外 rtk，同时保留合法 rtk 参数与现有白名单", () => {
	const git = compileSelectors(["git", "git diff"]);
	// 审查复现的直接策略入口。
	assert.equal(acceptRewrite("rtk git diff rtk", commands, "git diff", skip), false);
	assert.equal(acceptRewrite("rtk git diff rtk.exe", commands, "git diff", skip), false);
	assert.equal(acceptRewrite("rtk grep rtk -n INFO file", commands, "grep -n INFO file", skip), false);
	assert.equal(acceptRewrite("rtk pytest rtk -q", commands, "pytest -q", skip), false);
	assert.equal(acceptRewrite("rtk npm test rtk", commands, "npm test", skip), false);
	assert.equal(acceptRewrite("rtk npm run test rtk", commands, "npm run test", skip), false);
	assert.equal(acceptRewrite("rtk rtk git diff", commands, "git diff", skip), false);
	assert.equal(acceptRewrite("rtk git diff 'rtk'", commands, "git diff", skip), false);
	assert.equal(acceptRewrite("rtk grep --max-len 100000 --max 100000 rtk -n INFO file", commands, "grep -n INFO file", skip), false);
	// 没有 original 时也不能放行参数里的额外 rtk（无法证明它是原文参数）。
	assert.equal(acceptRewrite("rtk git diff rtk", commands), false);
	assert.equal(acceptRewrite("rtk grep rtk -n INFO file", commands), false);
	// 保留真正的前缀与原文本来就有的 rtk 参数。
	assert.equal(acceptRewrite("rtk git log --grep rtk", compileSelectors(["git"]), "git log --grep rtk", []), true);
	assert.equal(acceptRewrite("rtk grep rtk file", commands, "grep rtk file", skip), true);
	assert.equal(acceptRewrite("rtk git diff rtk", git, "git diff rtk", skip), true);
	assert.equal(acceptRewrite("A=1 rtk npm test", commands, "A=1 npm test", skip), true);
	assert.equal(acceptRewrite("cd .; rtk git diff", commands, "cd .; git diff", skip), true);
	assert.equal(
		acceptRewrite("rtk grep --max-len 100000 --max 100000 -n INFO file", commands, "grep -n INFO file", skip),
		true,
	);
});

test("转义感知 tokenize/isSimpleCommand：反斜杠与引号按 shell 语义处理", () => {
	assert.deepEqual(tokenize("grep -n a\\|b file"), ["grep", "-n", "a\\|b", "file"]);
	assert.deepEqual(tokenize("grep -n a\\;b file"), ["grep", "-n", "a\\;b", "file"]);
	assert.deepEqual(tokenize("grep -n a\\&b file"), ["grep", "-n", "a\\&b", "file"]);
	assert.deepEqual(tokenize("grep -n a\\ b file"), ["grep", "-n", "a\\ b", "file"]);
	assert.deepEqual(tokenize("grep -n 'a\\|b' file"), ["grep", "-n", "'a\\|b'", "file"]);
	assert.deepEqual(tokenize('grep -n "a\\"b|c" file'), ["grep", "-n", '"a\\"b|c"', "file"]);
	assert.deepEqual(tokenize("git diff a\\;b && echo x"), ["git", "diff", "a\\;b", "&&", "echo", "x"]);

	for (const command of [
		"grep -n a\\|b file",
		"grep -n a\\;b file",
		"grep -n a\\&b file",
		"grep -n a\\>b file",
		"grep -n a\\<b file",
		"grep -n a\\(b file",
		"grep -n a\\ b file",
		"grep -n 'a\\|b' file",
		'grep -n "a\\"b|c" file',
		'grep -n "a\\|b" file',
	]) {
		assert.equal(isSimpleCommand(command), true, command);
	}
	for (const command of [
		"grep -n a|b file",
		"grep -n a;b file",
		"grep -n a&b file",
		"grep -n a>b file",
		"grep -n a<b file",
		"grep -n a(b file",
		'grep -n "a\\"b" | cat',
	]) {
		assert.equal(isSimpleCommand(command), false, command);
	}
});

test("review-2 F1: 转义操作符/引号内额外 rtk 被拒绝，合法转义参数保留", () => {
	const original = "grep -n a\\|b file";
	assert.equal(isSimpleCommand(original), true);
	assert.equal(isPrefixInsertion(original, "grep -n a\\|rtk b file"), false);
	assert.equal(isPrefixInsertion(original, "grep -n a\\;rtk b file"), false);
	assert.equal(isPrefixInsertion(original, "grep -n a\\&rtk b file"), false);
	assert.equal(acceptRewrite("grep -n a\\|rtk b file", commands, original, skip), false);
	for (const candidate of [
		"rtk grep -n a\\|rtk b file",
		"rtk grep -n a\\;rtk b file",
		"rtk grep -n a\\&rtk b file",
		"rtk grep --max-len 100000 --max 100000 -n a\\|rtk b file",
	]) {
		assert.equal(isPrefixInsertion(original, candidate), false, candidate);
		assert.equal(acceptRewrite(candidate, commands, original, skip), false, candidate);
	}
	// 合法转义操作符与合法 grep 注入仍接受。
	assert.equal(isPrefixInsertion(original, "rtk grep -n a\\|b file"), true);
	assert.equal(acceptRewrite("rtk grep -n a\\|b file", commands, original, skip), true);
	assert.equal(
		acceptRewrite("rtk grep --max-len 100000 --max 100000 -n a\\|b file", commands, original, skip),
		true,
	);
	assert.equal(
		stripInjectedGrepFlags("rtk grep --max-len 100000 --max 100000 -n a\\|b file", original),
		"rtk grep -n a\\|b file",
	);
	assert.deepEqual(injectGrepSafeFlags("rtk grep -n a\\|b file"), {
		command: "rtk grep --max-len 100000 --max 100000 -n a\\|b file",
		injected: true,
	});
	assert.equal(
		acceptRewrite("rtk grep -n a\\;b file", commands, "grep -n a\\;b file", skip),
		true,
	);
	assert.equal(
		acceptRewrite("rtk grep -n a\\&b file", commands, "grep -n a\\&b file", skip),
		true,
	);
	// 原文参数本来含有 rtk（即使由转义操作符粘连）时，原样前缀插入仍合法。
	assert.equal(isPrefixInsertion("grep -n a\\|rtk file", "rtk grep -n a\\|rtk file"), true);
	assert.equal(
		acceptRewrite("rtk grep -n a\\|rtk file", commands, "grep -n a\\|rtk file", skip),
		true,
	);
	assert.equal(isPrefixInsertion("grep -n a\\|rtk file", "rtk grep -n a\\|rtk rtk file"), false);

	// git diff 的非保护参数同样受 token 不变量约束。
	const gitOriginal = "git diff a\\|b";
	assert.equal(isPrefixInsertion(gitOriginal, "rtk git diff a\\|rtk b"), false);
	assert.equal(acceptRewrite("rtk git diff a\\|rtk b", DEFAULT_COMMANDS, gitOriginal, DEFAULT_SKIP), false);
	assert.equal(isPrefixInsertion(gitOriginal, "rtk git diff a\\|b"), true);
	assert.equal(acceptRewrite("rtk git diff a\\|b", DEFAULT_COMMANDS, gitOriginal, DEFAULT_SKIP), true);
	assert.equal(acceptRewrite("rtk git diff a\\;b", DEFAULT_COMMANDS, "git diff a\\;b", DEFAULT_SKIP), true);

	// 引号/转义引号内也不能塞入额外 rtk。
	const quoted = 'grep -n "a\\"b|c" file';
	assert.equal(isPrefixInsertion(quoted, 'rtk grep -n "a\\"rtk|c" file'), false);
	assert.equal(acceptRewrite('rtk grep -n "a\\"rtk|c" file', commands, quoted, skip), false);
	assert.equal(isPrefixInsertion(quoted, 'rtk grep -n "a\\"b|c" file'), true);
	assert.equal(acceptRewrite('rtk grep -n "a\\"b|c" file', commands, quoted, skip), true);
	const quotedPipe = 'grep -n "a|b" file';
	assert.equal(isPrefixInsertion(quotedPipe, 'rtk grep -n "a|rtk b" file'), false);
	assert.equal(acceptRewrite('rtk grep -n "a|rtk b" file', commands, quotedPipe, skip), false);
	assert.equal(acceptRewrite('rtk grep -n "a|b" file', commands, quotedPipe, skip), true);
	const quotedBackslashPipe = 'grep -n "a\\|b" file';
	assert.equal(acceptRewrite('rtk grep -n "a\\|rtk b" file', commands, quotedBackslashPipe, skip), false);
	assert.equal(acceptRewrite('rtk grep -n "a\\|b" file', commands, quotedBackslashPipe, skip), true);
	const singleQuoted = "grep -n 'a\\|b' file";
	assert.equal(isPrefixInsertion(singleQuoted, "rtk grep -n 'a\\|rtk b' file"), false);
	assert.equal(isPrefixInsertion(singleQuoted, "rtk grep -n 'a\\|b' file"), true);
	assert.equal(acceptRewrite("rtk grep -n 'a\\|rtk b' file", commands, singleQuoted, skip), false);
	assert.equal(acceptRewrite("rtk grep -n 'a\\|b' file", commands, singleQuoted, skip), true);

	// 环境变量前缀 + 转义参数。
	const envOriginal = "A=1 grep -n a\\|b file";
	assert.equal(isPrefixInsertion(envOriginal, "A=1 rtk grep -n a\\|b file"), true);
	assert.equal(isPrefixInsertion(envOriginal, "A=1 rtk grep -n a\\|rtk b file"), false);
	assert.equal(acceptRewrite("A=1 rtk grep -n a\\|b file", commands, envOriginal, skip), true);
	assert.equal(acceptRewrite("A=1 rtk grep -n a\\|rtk b file", commands, envOriginal, skip), false);
});

test("review-3 ANSI-C/localization 引号：三个分段绕过 pair 与安全前缀均保守拒绝", () => {
	const pairs = [
		["git diff $'a\\'|git diff '", "rtk git diff $'a\\'|rtk git diff '"],
		["git diff $'a\\';git diff '", "rtk git diff $'a\\';rtk git diff '"],
		["git diff $'a\\'&&git diff '", "rtk git diff $'a\\'&&rtk git diff '"],
	];
	for (const [original, candidate] of pairs) {
		assert.equal(isSimpleCommand(original), false, original);
		assert.equal(isPrefixInsertion(original, candidate), false, candidate);
		assert.equal(acceptRewrite(candidate, DEFAULT_COMMANDS, original, DEFAULT_SKIP), false, candidate);
		// 只加正常 rtk 前缀也不自动改写（本策略未建模 ANSI-C 引号）。
		const safePrefix = `rtk ${original}`;
		assert.equal(isPrefixInsertion(original, safePrefix), false, safePrefix);
		assert.equal(acceptRewrite(safePrefix, DEFAULT_COMMANDS, original, DEFAULT_SKIP), false, safePrefix);
		// 没有 original 时，候选自身含 ANSI-C 引号同样拒绝。
		assert.equal(acceptRewrite(candidate, DEFAULT_COMMANDS, undefined, DEFAULT_SKIP), false, candidate);
	}
});

test("review-3: grep 的 ANSI-C/localization 变体、注入与原 rtk 参数均拒绝", () => {
	const variants = [
		["grep -n $'a|b' file", "rtk grep -n $'a|b' file", "rtk grep --max-len 100000 --max 100000 -n $'a|b' file"],
		["grep -n $'a\\'|b' file", "rtk grep -n $'a\\'|b' file", "rtk grep --max-len 100000 --max 100000 -n $'a\\'|b' file"],
		['grep -n $"a|b" file', 'rtk grep -n $"a|b" file', 'rtk grep --max-len 100000 --max 100000 -n $"a|b" file'],
		["grep -n $'a|rtk' file", "rtk grep -n $'a|rtk' file", "rtk grep --max-len 100000 --max 100000 -n $'a|rtk' file"],
	];
	for (const [original, safePrefix, injected] of variants) {
		assert.equal(isSimpleCommand(original), false, original);
		for (const candidate of [safePrefix, injected, `rtk grep -n $'a|rtk b' file`]) {
			assert.equal(isPrefixInsertion(original, candidate), false, candidate);
			assert.equal(acceptRewrite(candidate, commands, original, skip), false, candidate);
		}
		assert.equal(acceptRewrite(safePrefix, commands, undefined, skip), false, safePrefix);
	}
	assert.equal(
		acceptRewrite("rtk git diff $'a'", DEFAULT_COMMANDS, "git diff $'a'", DEFAULT_SKIP),
		false,
	);
	assert.equal(
		isPrefixInsertion("git diff $'a'", "rtk git diff $'a'"),
		false,
	);
	// 原命令安全、候选自身带未建模引号时同样拒绝注入/改写。
	assert.equal(isPrefixInsertion("grep -n INFO file", "rtk grep -n $'a|b' file"), false);
	assert.equal(acceptRewrite("rtk grep -n $'a|b' file", commands, "grep -n INFO file", skip), false);
});

test("review-3: 普通引号、转义美元符与合法原 rtk 参数仍接受", () => {
	// 单引号内字面 $，不构成 ANSI-C 引号。
	assert.equal(isSimpleCommand("grep -n '$' file"), true);
	assert.equal(isPrefixInsertion("grep -n '$' file", "rtk grep -n '$' file"), true);
	assert.equal(acceptRewrite("rtk grep -n '$' file", commands, "grep -n '$' file", skip), true);
	assert.equal(
		acceptRewrite("rtk grep --max-len 100000 --max 100000 -n '$' file", commands, "grep -n '$' file", skip),
		true,
	);
	// 转义美元符后的引号是普通单引号，不是 ANSI-C 引号。
	const escapedDollar = "grep -n \\$'x' file";
	assert.equal(isSimpleCommand(escapedDollar), true);
	assert.equal(isPrefixInsertion(escapedDollar, `rtk ${escapedDollar}`), true);
	assert.equal(acceptRewrite(`rtk ${escapedDollar}`, commands, escapedDollar, skip), true);
	// 双引号内的 $' 不作为 ANSI-C 构造。
	assert.equal(isSimpleCommand('grep -n "$\'a\'" file'), true);
	assert.equal(acceptRewrite('rtk grep -n "$\'a\'" file', commands, 'grep -n "$\'a\'" file', skip), true);
	// 既有合法反向用例保持。
	assert.equal(acceptRewrite("rtk grep -n a\\|b file", commands, "grep -n a\\|b file", skip), true);
	assert.equal(acceptRewrite("rtk grep -n rtk file", commands, "grep -n rtk file", skip), true);
	assert.equal(acceptRewrite("rtk git log --grep rtk", compileSelectors(["git"]), "git log --grep rtk", []), true);
	assert.equal(acceptRewrite("A=1 rtk npm test", commands, "A=1 npm test", skip), true);
	assert.equal(acceptRewrite("cd .; rtk git diff", commands, "cd .; git diff", skip), true);
});

test("review-4: 未建模参数/算术展开 ${...} $[...] $((...)) 全链路拒绝", () => {
	const original = "git diff ${x:-git diff;git diff }";
	const candidate = "rtk git diff ${x:-git diff;rtk git diff }";
	assert.equal(isSimpleCommand(original), false);
	assert.equal(isPrefixInsertion(original, candidate), false);
	assert.equal(acceptRewrite(candidate, DEFAULT_COMMANDS, original, DEFAULT_SKIP), false);
	assert.equal(acceptRewrite(candidate, DEFAULT_COMMANDS, undefined, DEFAULT_SKIP), false);
	assert.equal(isPrefixInsertion(original, `rtk ${original}`), false);
	assert.equal(acceptRewrite(`rtk ${original}`, DEFAULT_COMMANDS, original, DEFAULT_SKIP), false);

	const variants = [
		["git diff ${x:-git diff|git diff }", "rtk git diff ${x:-git diff|rtk git diff }"],
		["git diff ${x:-git diff&&git diff }", "rtk git diff ${x:-git diff&&rtk git diff }"],
		["git diff ${x:-${y:-git diff;git diff }}", "rtk git diff ${x:-${y:-git diff;rtk git diff }}"],
		['git diff ${x:-"git diff;git diff"}', 'rtk git diff ${x:-"git diff;rtk git diff"}'],
		["grep -n ${x:-a|b} file", "rtk grep -n ${x:-a|b} file"],
		["grep -n ${x:-a;b} file", "rtk grep -n ${x:-a;rtk b} file"],
		["grep -n ${x:-rtk} file", "rtk grep -n ${x:-rtk} file"],
		["grep -n ${x:-a|b} file", "rtk grep --max-len 100000 --max 100000 -n ${x:-a|b} file"],
		["npm test ${x:-a}", "rtk npm test ${x:-a}"],
		["npm test ${x:-a;b}", "npm test ${x:-a;rtk b}"],
		["git diff $[1|2]", "rtk git diff $[1|2]"],
		["git diff $((1|2))", "rtk git diff $((1|2))"],
		["grep -n $[1|2] file", "rtk grep -n $[1|2] file"],
		["grep -n $((1|2)) file", "rtk grep -n $((1|2)) file"],
	];
	for (const [originalVariant, candidateVariant] of variants) {
		assert.equal(isSimpleCommand(originalVariant), false, originalVariant);
		for (const candidateToCheck of [candidateVariant, `rtk ${originalVariant}`]) {
			assert.equal(isPrefixInsertion(originalVariant, candidateToCheck), false, candidateToCheck);
			assert.equal(acceptRewrite(candidateToCheck, commands, originalVariant, skip), false, candidateToCheck);
		}
		assert.equal(acceptRewrite(candidateVariant, commands, undefined, skip), false, candidateVariant);
	}
});

test("review-4: 普通 $VAR、引号内/转义展开与普通括号参数仍接受", () => {
	const legit = [
		"grep -n $VAR file",
		"git diff $HOME",
		'grep -n "${x:-a|b}" file',
		"grep -n '${x:-a|b}' file",
		"grep -n \\${x:-a} file",
		"git diff \\${x:-a}",
		'git diff "${x:-git diff;git diff }"',
		"git diff '$[1|2]'",
		'git diff "$[1|2]"',
		'git diff "${x:-${y:-a|b}}"',
		'grep -n "(foo)" file',
		"grep -n \\(foo\\) file",
		'grep -n "<(x)" file',
		"grep -n '<(x)' file",
		"grep -n \\(a\\|b\\) file",
	];
	for (const original of legit) {
		assert.equal(isSimpleCommand(original), true, original);
		assert.equal(isPrefixInsertion(original, `rtk ${original}`), true, original);
		assert.equal(acceptRewrite(`rtk ${original}`, commands, original, skip), true, original);
	}
	assert.equal(
		acceptRewrite("rtk grep --max-len 100000 --max 100000 -n \"${x:-a|b}\" file", commands, 'grep -n "${x:-a|b}" file', skip),
		true,
	);
	// 既有重定向/转义操作符的合法用例保持不变。
	assert.equal(isPrefixInsertion("git status 2>&1", "rtk git status 2>&1"), true);
	assert.equal(acceptRewrite("rtk grep -n a\\|b file", commands, "grep -n a\\|b file", skip), true);
});

test("task-24: 未引用/未转义的进程替换与子 shell 保守拒绝，引号内不误伤", () => {
	const cases = [
		["git diff <(git diff)", "rtk git diff <(git diff)"],
		["git diff >(cat)", "rtk git diff >(cat)"],
		["git diff (git diff)", "rtk git diff (git diff)"],
		["git diff $(git diff; git diff)", "rtk git diff $(git diff; rtk git diff)"],
		["(git diff; git diff)", "(rtk git diff; rtk git diff)"],
		["git diff <(git diff; git diff)", "rtk git diff <(git diff; rtk git diff)"],
		["git diff `git diff; git diff`", "rtk git diff `git diff; rtk git diff`"],
		["git diff && [[ git diff && git diff ]]", "rtk git diff && [[ git diff && rtk git diff ]]"],
		["[[ git diff && git diff ]]", "[[ git diff && rtk git diff ]]"],
	];
	for (const [original, candidate] of cases) {
		assert.equal(isSimpleCommand(original), false, original);
		assert.equal(isPrefixInsertion(original, candidate), false, candidate);
		assert.equal(acceptRewrite(candidate, DEFAULT_COMMANDS, original, DEFAULT_SKIP), false, candidate);
		assert.equal(isPrefixInsertion(original, `rtk ${original}`), false, original);
		assert.equal(acceptRewrite(`rtk ${original}`, DEFAULT_COMMANDS, original, DEFAULT_SKIP), false, original);
	}
	// 引号/转义内的 <(、>(、括号均不误伤。
	for (const original of [
		'grep -n "<(x)" file',
		"grep -n '<(x)' file",
		'grep -n ">(x)" file',
		"grep -n \\(foo\\) file",
		"grep -n \\(a\\|b\\) file",
	]) {
		assert.equal(isSimpleCommand(original), true, original);
		assert.equal(acceptRewrite(`rtk ${original}`, DEFAULT_COMMANDS, original, DEFAULT_SKIP), true, original);
	}
});

test("无 rtk 段的候选不算有效改写", () => {
	assert.equal(acceptRewrite("git diff", commands, "git diff", skip), false);
	assert.equal(acceptRewrite("echo hi", commands), false);
});

test("无法识别的 rtk 包装不会被静默放行", () => {
	assert.equal(acceptRewrite("sudo rtk git log", compileSelectors(["git"]), "sudo git log", skip), false);
	assert.equal(acceptRewrite("sudo rtk git diff", compileSelectors(["git"]), "sudo git diff", skip), false);
});

test("P0: 精确注入的 grep 安全参数被接受", () => {
	const injected = "rtk grep --max-len 100000 --max 100000 -n INFO logs/build.log";
	const original = "grep -n INFO logs/build.log";
	assert.equal(acceptRewrite(injected, commands, original, skip), true);
	assert.equal(
		stripInjectedGrepFlags(injected, original),
		"rtk grep -n INFO logs/build.log",
	);
	assert.equal(
		acceptRewrite("A=1 rtk grep --max-len 100000 --max 100000 -n INFO file", commands, "A=1 grep -n INFO file", skip),
		true,
	);
});

test("P0: 任何其他参数改动 / 非法注入位置都拒绝", () => {
	const c = compileSelectors(["grep", "diff"]);
	const original = "grep -n INFO logs/build.log";
	for (const candidate of [
		"rtk grep --max-len 99999 --max 100000 -n INFO logs/build.log",
		"rtk grep --max-len 100000 --max 100000 -n INFO other.log",
		"rtk grep --max 100000 --max-len 100000 -n INFO logs/build.log",
		"rtk grep --max-len 100000 -n INFO logs/build.log",
		"rtk grep --max-len 100000 --max 100000 --max 100000 -n INFO logs/build.log",
		"rtk grep -n INFO logs/build.log --max-len 100000 --max 100000",
	]) {
		assert.equal(acceptRewrite(candidate, c, original, skip), false, candidate);
	}
	assert.equal(
		acceptRewrite("rtk diff --max-len 100000 --max 100000 a b", c, "diff a b", skip),
		false,
	);
});

test("P0: 用户显式 --max/--max-len 时禁止注入与自动恢复", () => {
	for (const original of [
		"grep --max 50 -n INFO logs/build.log",
		"grep --max=50 -n INFO logs/build.log",
		"grep --max-len 12 -n INFO logs/build.log",
		"grep --max-len=12 -n INFO logs/build.log",
	]) {
		const direct = `rtk ${original}`;
		const injected = `rtk grep --max-len 100000 --max 100000 ${original.slice(5)}`;
		assert.equal(acceptRewrite(direct, commands, original, skip), true, original);
		assert.equal(stripInjectedGrepFlags(injected, original), null, original);
		assert.equal(acceptRewrite(injected, commands, original, skip), false, injected);
	}
});

test("stripInjectedGrepFlags 只剥离紧跟在 rtk grep 后的精确序列", () => {
	assert.equal(
		stripInjectedGrepFlags("rtk grep -n INFO file", "grep -n INFO file"),
		null,
	);
	assert.equal(
		stripInjectedGrepFlags('rtk grep --max-len 100000 --max 100000 -n "rtk grep" file', 'grep -n "rtk grep" file'),
		'rtk grep -n "rtk grep" file',
	);
});

test("manualTestRewrite: 仅为简单 npm test / npm run test 生成纯前缀改写", () => {
	assert.equal(manualTestRewrite("npm test"), "rtk npm test");
	assert.equal(manualTestRewrite("npm test -- --runInBand"), "rtk npm test -- --runInBand");
	assert.equal(manualTestRewrite("npm run test"), "rtk npm run test");
	assert.equal(manualTestRewrite("npm run test -- --watch=false"), "rtk npm run test -- --watch=false");
	assert.equal(manualTestRewrite("A=1 npm test -- --runInBand"), "A=1 rtk npm test -- --runInBand");
	for (const original of [
		"npm Install",
		"npm install",
		"npm run lint",
		"npm run lint test",
		"npm test:unit",
		"npm run test:unit",
		"npm test | tee out.log",
		"npm test && echo done",
		"npm test; ls",
		"echo npm test",
		"rtk npm test",
		"npm test > out.log",
	]) {
		assert.equal(manualTestRewrite(original), undefined, original);
	}
});

test("manualTestRewrite 产物仍需通过策略闸门", () => {
	const candidate = manualTestRewrite("npm test");
	assert.equal(acceptRewrite(candidate, compileSelectors(["npm test"]), "npm test", skip), true);
	assert.equal(acceptRewrite(candidate, compileSelectors(["npm run test"]), "npm test", skip), false);
	assert.equal(acceptRewrite(candidate, compileSelectors(["npm test"]), "npm test", compileSelectors(["npm test"])), false);
});

test("npm test 与 npm run test 选择器不相互冒充", () => {
	assert.equal(acceptRewrite("rtk npm run test", compileSelectors(["npm test"]), "npm run test", skip), false);
	assert.equal(acceptRewrite("rtk npm test", compileSelectors(["npm run test"]), "npm test", skip), false);
});

console.log(failed === 0 ? "\nall policy cases passed" : `\n${failed} policy case(s) failed`);
process.exit(failed === 0 ? 0 : 1);
