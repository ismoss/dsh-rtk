/**
 * dsh-rtk 0.2 的纯策略层：不改文件、不调 rtk，只回答“这条改写能不能接受”。
 *
 * 默认只放有实测收益或明确安全依据的命令形态；任何 rtk 改写段都必须
 * 通过严格 token 不变量、skip 优先、命令选择器与受保护命令的简单命令检查。
 */

/** 默认允许改写的命令选择器。 */
export const DEFAULT_COMMANDS = ["grep", "git diff", "pytest", "npm test", "npm run test"];

/** 默认跳过的低价值/负收益选择器；优先级高于 commands。 */
export const DEFAULT_SKIP = ["git status", "git log", "git show", "git diff --stat", "diff"];

const OPERATORS = ["&&", "||", "|", ";", "&"];

/**
 * 把一个命令切成 token：空白分隔，运算符单独成 token，引号原样保留。
 * 这与 0.1.0 的 tokens() 规则一致，供策略层与旧调用方共用。
 * @param {string} text
 * @returns {string[]}
 */
export function tokenize(text) {
	return scanTokens(text).map((entry) => entry.token);
}

/**
 * 转义感知的 shell 扫描器：token 边界、运算符与引号统一按 Bash 规则处理。
 *   - 单引号内全部字面；反斜杠不转义。
 *   - 双引号内反斜杠仅转义 $、`、"、\ 与换行；其它字符前的反斜杠保留字面。
 *   - 单引号外反斜杠转义下一个字符；被转义的 | ; & 等不作分隔符。
 *   - 单引号外未转义的 $' / $"、${、$[、$((、未建模的括号/进程替换与 ` 以及
 *     [[ / ]] 条件表达式不建模，仅标记为 unsupportedSyntax；策略入口据此
 *     保守拒绝，不尝试猜测其分组。
 * @param {string} text
 * @returns {{
 *   entries:{token:string,start:number,end:number,operator?:boolean}[],
 *   boundaries:{kind:string,token:string,start:number,end:number}[],
 *   forbidden:boolean,
 *   quoteClosed:boolean,
 *   unsupportedSyntax:boolean,
 * }}
 */
function scanShell(text) {
	const entries = [];
	const boundaries = [];
	let current = "";
	let start = -1;
	let quote = null;
	let forbidden = false;
	let unsupportedSyntax = false;
	const flush = (end) => {
		if (current !== "") {
			if (current === "[[" || current === "]]") unsupportedSyntax = true;
			entries.push({ token: current, start, end });
			current = "";
			start = -1;
		}
	};
	const pushOperator = (op, index) => {
		flush(index);
		entries.push({ token: op, start: index, end: index + op.length, operator: true });
		boundaries.push({ kind: "operator", token: op, start: index, end: index + op.length });
		forbidden = true;
	};
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		if (quote === "'") {
			if (current === "") start = i;
			current += ch;
			if (ch === "'") quote = null;
			continue;
		}
		if (quote === '"') {
			if (ch === "\\" && i + 1 < text.length) {
				const next = text[i + 1];
				if (next === '"' || next === "\\" || next === "$" || next === "`" || next === "\n") {
					if (current === "") start = i;
					current += ch + next;
					i += 1;
					continue;
				}
			}
			if (current === "") start = i;
			current += ch;
			if (ch === '"') quote = null;
			continue;
		}
		// 单引号外：反斜杠转义下一个字符，元字符失去分隔/操作符含义。
		if (ch === "\\" && i + 1 < text.length) {
			if (current === "") start = i;
			current += ch + text[i + 1];
			i += 1;
			continue;
		}
		if (ch === "$" && i + 1 < text.length) {
			const next = text[i + 1];
			if (next === "'" || next === '"' || next === "{" || next === "[" || next === "(") {
				// $' / $"、${...}、$[...]、$((...))、$(...) 等未建模展开：保守拒绝。
				unsupportedSyntax = true;
			}
		}
		if (ch === "(" || ch === ")" || ch === "`") unsupportedSyntax = true;
		if (ch === '"' || ch === "'") {
			if (current === "") start = i;
			quote = ch;
			current += ch;
			continue;
		}
		if (ch === "\n" || ch === "\r") {
			flush(i);
			boundaries.push({ kind: "newline", token: ch, start: i, end: i + 1 });
			continue;
		}
		if (/\s/.test(ch)) {
			flush(i);
			continue;
		}
		const op = OPERATORS.find((candidate) => text.startsWith(candidate, i));
		if (op !== undefined) {
			pushOperator(op, i);
			i += op.length - 1;
			continue;
		}
		if (ch === "<" || ch === ">" || ch === "(" || ch === ")") forbidden = true;
		if (current === "") start = i;
		current += ch;
	}
	flush(text.length);
	return { entries, boundaries, forbidden, quoteClosed: quote === null, unsupportedSyntax };
}

/**
 * 带源码区间的 token 扫描；区间用于原位注入/剥离 grep 安全参数。
 * @param {string} text
 * @returns {{token:string,start:number,end:number,operator?:boolean}[]}
 */
function scanTokens(text) {
	return scanShell(text).entries;
}

/** 命令是否含有扫描器未建模的引号/参数展开/复合语法。 */
function hasUnsupportedShellSyntax(text) {
	return typeof text === "string" && scanShell(text).unsupportedSyntax;
}

/** 去掉 token 最外层成对引号；仅用于语义比较，不用于改写文本。 */
function unquote(token) {
	if (token.length >= 2) {
		const first = token[0];
		const last = token[token.length - 1];
		if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
			return token.slice(1, -1);
		}
	}
	return token;
}

/**
 * 把配置里的选择器列表编译成小写 token 数组。
 * 接受字符串数组、Set<string>，以及已编译的 string[][]（幂等）。
 * @param {string[]|Set<string>|string[][]|string|undefined|null} values
 * @returns {string[][]}
 */
export function compileSelectors(values) {
	if (values === undefined || values === null) return [];
	const list = typeof values === "string"
		? [values]
		: values instanceof Set
			? [...values]
			: Array.isArray(values)
				? values
				: [];
	const compiled = [];
	for (const value of list) {
		const tokens = (Array.isArray(value) ? value.map(String) : tokenize(String(value))).map((token) => token.toLowerCase());
		const cleaned = tokens.filter((token) => token !== "");
		if (cleaned.length > 0) compiled.push(cleaned);
	}
	return compiled;
}

/**
 * 简单命令：不含未引用的管道/逻辑/后台/分组/重定向，也不含命令替换或换行。
 * 引号与反斜杠转义内的元字符不算；失败时返回 false（保守拒绝受保护改写）。
 * @param {string} command
 * @returns {boolean}
 */
export function isSimpleCommand(command) {
	if (typeof command !== "string" || command.trim() === "") return false;
	if (/[\r\n]/.test(command)) return false;
	if (command.includes("$(") || command.includes("`")) return false;
	const scan = scanShell(command);
	return scan.quoteClosed && !scan.forbidden && !scan.unsupportedSyntax && scan.boundaries.length === 0;
}

function isAssignment(token) {
	return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

function isRtkToken(token) {
	const lower = token.toLowerCase();
	return lower === "rtk" || lower === "rtk.exe";
}

/**
 * 找到命令真正开始的位置：跳过 shell 赋值、env、command、exec 包装与其选项。
 * 只识别这些 RTK 会保留/产生的包装；未知包装（如 sudo）不跳过，从而不会被误当 rtk。
 * @param {string[]} tokens 已去引号的 token。
 * @returns {number}
 */
function findCommandStart(tokens) {
	let i = 0;
	while (i < tokens.length) {
		const token = tokens[i];
		if (i === 0 && token === "&") {
			i += 1;
			continue;
		}
		if (isAssignment(token)) {
			i += 1;
			continue;
		}
		const lower = token.toLowerCase();
		if (lower === "env") {
			i += 1;
			while (i < tokens.length) {
				const option = tokens[i];
				if (isAssignment(option)) {
					i += 1;
					continue;
				}
				if (option === "--") {
					i += 1;
					break;
				}
				if (!option.startsWith("-")) break;
				const valueOptions = new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]);
				if (!option.includes("=") && valueOptions.has(option)) i += 2;
				else i += 1;
			}
			continue;
		}
		if (lower === "command") {
			i += 1;
			while (i < tokens.length && tokens[i].startsWith("-")) {
				if (tokens[i] === "--") {
					i += 1;
					break;
				}
				i += 1;
			}
			continue;
		}
		if (lower === "exec") {
			i += 1;
			while (i < tokens.length && tokens[i].startsWith("-")) {
				if (tokens[i] === "-a" && i + 1 < tokens.length) {
					i += 2;
					continue;
				}
				if (tokens[i] === "--") {
					i += 1;
					break;
				}
				i += 1;
			}
			continue;
		}
		break;
	}
	return i;
}

/** 规范化 git 全局选项，返回子命令及其后的参数。 */
function normalizeGitArgs(args) {
	const separateValue = new Set([
		"-C",
		"-c",
		"--git-dir",
		"--work-tree",
		"--namespace",
		"--super-prefix",
		"--config-env",
		"--attr-source",
	]);
	const attachedPrefixes = [
		"-C",
		"-c",
		"--git-dir=",
		"--work-tree=",
		"--namespace=",
		"--super-prefix=",
		"--config-env=",
		"--attr-source=",
		"--exec-path=",
		"--list-cmds=",
	];
	let i = 0;
	while (i < args.length) {
		const token = args[i];
		if (token === "--") {
			i += 1;
			break;
		}
		if (!token.startsWith("-")) break;
		if (separateValue.has(token)) {
			i += 2;
			continue;
		}
		if (attachedPrefixes.some((prefix) => token.startsWith(prefix) && token !== prefix)) {
			i += 1;
			continue;
		}
		// 其他全局开关（--no-pager、-p、--bare 等）不取参数；未知选项也只跳自身，
		// 若它实际带值，会把值当成子命令从而保守拒绝，不会错误放行。
		i += 1;
	}
	return args.slice(i);
}

/**
 * 从一个命令段里识别 rtk 调用并打印规范化的“工具 + 子命令 + 参数”token。
 * 环境变量前缀与 env/command/exec 包装也会被检查。
 * @param {string} segment
 * @returns {{tool:string,tokens:string[]}|null}
 */
export function normalizeRtkSegment(segment) {
	if (typeof segment !== "string") return null;
	const raw = tokenize(segment);
	const tokens = raw.map(unquote);
	const start = findCommandStart(tokens);
	if (start >= tokens.length || !isRtkToken(tokens[start])) return null;
	const argv = tokens.slice(start + 1);
	if (argv.length === 0) return null;
	const tool = argv[0].toLowerCase();
	if (tool === "git") {
		return { tool, tokens: ["git", ...normalizeGitArgs(argv.slice(1))] };
	}
	return { tool, tokens: [tool, ...argv.slice(1)] };
}

function selectorMatches(selector, normalized) {
	const sel = selector.map((token) => unquote(token).toLowerCase());
	const got = normalized.tokens.map((token) => unquote(token).toLowerCase());
	if (sel.length === 0 || got.length === 0 || sel[0] !== got[0]) return false;
	if (sel.length === 1) return true;
	if (sel[0] === "git") {
		if (got.length < 2 || sel[1] !== got[1]) return false;
		if (sel.length === 2) return true;
		const segmentArgs = got.slice(2);
		return sel.slice(2).every((arg) => segmentArgs.some((gotArg) =>
			gotArg === arg || (arg.startsWith("-") && !arg.includes("=") && gotArg.startsWith(`${arg}=`))));
	}
	if (sel.length > got.length) return false;
	for (let i = 0; i < sel.length; i += 1) {
		if (sel[i] !== got[i]) return false;
	}
	return true;
}

function isProtectedSegment(normalized) {
	const tokens = normalized.tokens.map((token) => unquote(token).toLowerCase());
	if (tokens[0] === "grep" || tokens[0] === "pytest") return true;
	if (tokens[0] === "npm" && (tokens[1] === "test" || (tokens[1] === "run" && tokens[2] === "test"))) return true;
	return false;
}

/**
 * 判断一条已接受改写的保护类别；受保护段只可能在简单命令里（acceptRewrite 已保证）。
 * @param {string} rewritten
 * @returns {{guarded:boolean,grep:boolean,rtkSegments:number}}
 */
export function classifyRtkRewrite(rewritten) {
	const result = { guarded: false, grep: false, rtkSegments: 0 };
	if (typeof rewritten !== "string") return result;
	for (const segment of splitCommandSegments(rewritten)) {
		const normalized = normalizeRtkSegment(segment);
		if (normalized === null) continue;
		result.rtkSegments += 1;
		if (!isProtectedSegment(normalized)) continue;
		result.guarded = true;
		const tokens = normalized.tokens.map((token) => unquote(token).toLowerCase());
		if (tokens[0] === "grep") result.grep = true;
	}
	return result;
}

function containsRtkToken(segment) {
	return tokenize(segment).some((token) => isRtkToken(unquote(token)));
}

/**
 * 按未引用的运算符切分命令段（引号/反斜杠内的运算符不切）。
 * @param {string} text
 * @returns {string[]}
 */
function splitCommandSegments(text) {
	const { boundaries } = scanShell(text);
	const segments = [];
	let cut = 0;
	for (const boundary of boundaries) {
		const piece = text.slice(cut, boundary.start);
		if (piece.trim() !== "") segments.push(piece);
		cut = boundary.end;
	}
	const tail = text.slice(cut);
	if (tail.trim() !== "") segments.push(tail);
	return segments;
}

function isGrepLimitToken(token) {
	const lower = unquote(token).toLowerCase();
	return lower === "--max" || lower === "--max-len" || lower.startsWith("--max=") || lower.startsWith("--max-len=");
}

/** 原命令是否已显式指定 RTK grep 的 --max / --max-len。 */
export function grepHasExplicitLimit(command) {
	if (typeof command !== "string") return false;
	return tokenize(command).some((token) => isGrepLimitToken(token));
}

function tokenListsEqual(left, right) {
	if (left.length !== right.length) return false;
	for (let i = 0; i < left.length; i += 1) {
		if (left[i] !== right[i]) return false;
	}
	return true;
}

function splitTokenGroups(tokens) {
	const groups = [[]];
	const separators = [];
	for (const token of tokens) {
		if (OPERATORS.includes(token)) {
			separators.push(token);
			groups.push([]);
		} else {
			groups[groups.length - 1].push(token);
		}
	}
	return { groups, separators };
}

/**
 * 一个命令段只允许两种情况：原样不变，或在命令位置单次插入 rtk/rtk.exe。
 * 命令位置是 env 赋值/已识别包装器之后的第一项；原文本来就在参数里的 rtk 不
 * 会阻止这条检查（它必须原样出现在候选里）。参数位置新增/重复的 rtk 一律拒绝。
 */
function segmentMatchesPrefixInsertion(originalTokens, candidateTokens) {
	if (tokenListsEqual(originalTokens, candidateTokens)) return true;
	if (candidateTokens.length !== originalTokens.length + 1) return false;
	const originalUnquoted = originalTokens.map(unquote);
	const commandStart = findCommandStart(originalUnquoted);
	if (commandStart >= originalTokens.length) return false;
	if (isRtkToken(originalUnquoted[commandStart])) return false;
	const inserted = candidateTokens[commandStart];
	if (inserted !== "rtk" && inserted !== "rtk.exe") return false;
	for (let i = 0; i < commandStart; i += 1) {
		if (candidateTokens[i] !== originalTokens[i]) return false;
	}
	for (let i = commandStart; i < originalTokens.length; i += 1) {
		if (candidateTokens[i + 1] !== originalTokens[i]) return false;
	}
	return true;
}

/**
 * 硬不变式：每个被改写的原始命令段只允许在其命令位置插入一个 rtk/rtk.exe，
 * 不能增删改任何参数、引号内容或命令分隔符；原文已有的 rtk 参数必须原样保留。
 * 环境变量赋值、env/command/exec 包装器与复合段的其它段都不改变。
 */
export function isPrefixInsertion(original, rewritten) {
	if (typeof original !== "string" || typeof rewritten !== "string") return false;
	if (hasUnsupportedShellSyntax(original) || hasUnsupportedShellSyntax(rewritten)) return false;
	const originalGroups = splitTokenGroups(tokenize(original));
	const candidateGroups = splitTokenGroups(tokenize(rewritten));
	if (originalGroups.groups.length !== candidateGroups.groups.length) return false;
	if (!tokenListsEqual(originalGroups.separators, candidateGroups.separators)) return false;
	for (let i = 0; i < originalGroups.groups.length; i += 1) {
		if (!segmentMatchesPrefixInsertion(originalGroups.groups[i], candidateGroups.groups[i])) return false;
	}
	return true;
}

/**
 * 窄范围例外：只接受把命令位置的 `python -m pytest` / `python3 -m pytest`
 * 精确替换为 `rtk pytest`。参数、引号原文、前置赋值与 env/command/exec
 * 包装及其参数逐 token 不变，且原命令与候选都必须是简单命令。
 * 其余命令形态仍只走 isPrefixInsertion 的不变量。
 */
function isAllowedPythonModulePytestRewrite(original, rewritten) {
	if (typeof original !== "string" || typeof rewritten !== "string") return false;
	if (!isSimpleCommand(original) || !isSimpleCommand(rewritten)) return false;
	const originalTokens = tokenize(original);
	const candidateTokens = tokenize(rewritten);
	const originalStart = findCommandStart(originalTokens.map(unquote));
	const candidateStart = findCommandStart(candidateTokens.map(unquote));
	if (originalStart + 2 >= originalTokens.length) return false;
	if (candidateStart !== originalStart) return false;
	// 只识别裸命令位置的 python/python3 -m pytest；其它解释器/引号形态不放行。
	if (originalTokens[originalStart] !== "python" && originalTokens[originalStart] !== "python3") return false;
	if (originalTokens[originalStart + 1] !== "-m" || originalTokens[originalStart + 2] !== "pytest") return false;
	// 前置赋值与包装器（含选项、值与引号原文）必须逐 token 相同。
	for (let i = 0; i < originalStart; i += 1) {
		if (candidateTokens[i] !== originalTokens[i]) return false;
	}
	// 命令位置恰好替换为 rtk pytest 两个 token。
	if (candidateTokens.length !== originalTokens.length - 1) return false;
	if (candidateTokens[originalStart] !== "rtk" || candidateTokens[originalStart + 1] !== "pytest") return false;
	// 三个原始 token 之后的全部参数（含引号与转义原文）逐 token 一致。
	for (let i = originalStart + 3; i < originalTokens.length; i += 1) {
		if (candidateTokens[i - 1] !== originalTokens[i]) return false;
	}
	return true;
}

/**
 * 在受保护的单条 rtk grep 后原位注入 RTK 安全参数。
 * 仅对已含 rtk grep 的简单命令生效；已有 --max/--max-len 时不重复注入。
 * @param {string} rewritten
 * @returns {{command:string,injected:boolean}}
 */
export function injectGrepSafeFlags(rewritten) {
	if (typeof rewritten !== "string" || !isSimpleCommand(rewritten)) {
		return { command: rewritten, injected: false };
	}
	const entries = scanTokens(rewritten);
	const tokens = entries.map((entry) => unquote(entry.token));
	const start = findCommandStart(tokens);
	if (start < 0 || start >= entries.length || !isRtkToken(tokens[start])) {
		return { command: rewritten, injected: false };
	}
	const grepIndex = start + 1;
	if (grepIndex >= entries.length || tokens[grepIndex].toLowerCase() !== "grep") {
		return { command: rewritten, injected: false };
	}
	if (entries.slice(grepIndex + 1).some((entry) => isGrepLimitToken(entry.token))) {
		return { command: rewritten, injected: false };
	}
	const insertAt = entries[grepIndex].end;
	const command = `${rewritten.slice(0, insertAt)} --max-len 100000 --max 100000${rewritten.slice(insertAt)}`;
	return { command, injected: true };
}

/**
 * 若 rewritten 相对 original 只多了插件注入的精确 grep 安全参数，返回剥离后的命令；
 * 否则返回 null。仅允许简单 grep 且原命令没有显式 --max/--max-len。
 * @param {string} rewritten
 * @param {string} [original]
 * @returns {string|null}
 */
export function stripInjectedGrepFlags(rewritten, original) {
	if (typeof rewritten !== "string" || !isSimpleCommand(rewritten)) return null;
	if (original !== undefined) {
		if (typeof original !== "string" || !isSimpleCommand(original)) return null;
		const originalTokens = tokenize(original).map(unquote);
		const originalStart = findCommandStart(originalTokens);
		if (originalStart >= originalTokens.length) return null;
		// 原命令必须是以 grep 为工具的命令，且本身尚未被 rtk 包装。
		if (isRtkToken(originalTokens[originalStart])) return null;
		if (originalTokens[originalStart].toLowerCase() !== "grep") return null;
		if (originalTokens.some((token) => isGrepLimitToken(token))) return null;
	}
	const entries = scanTokens(rewritten);
	const tokens = entries.map((entry) => unquote(entry.token));
	const start = findCommandStart(tokens);
	if (start < 0 || start >= entries.length || !isRtkToken(tokens[start])) return null;
	const grepIndex = start + 1;
	if (grepIndex >= entries.length || tokens[grepIndex].toLowerCase() !== "grep") return null;
	const expected = ["--max-len", "100000", "--max", "100000"];
	const first = grepIndex + 1;
	for (let k = 0; k < expected.length; k += 1) {
		if (entries[first + k] === undefined || entries[first + k].token !== expected[k]) return null;
	}
	const removeStart = entries[grepIndex].end;
	const removeEnd = entries[first + expected.length - 1].end;
	return rewritten.slice(0, removeStart) + rewritten.slice(removeEnd);
}

/**
 * 二次把关：检查每条 rtk 改写段的 skip / commands / 简单命令 / token 不变量。
 * skip 缺省按 DEFAULT_SKIP；显式 [] 才关闭跳过。
 * @param {string} rewritten
 * @param {string[]|Set<string>|string[][]|undefined} selectors
 * @param {string} [original]
 * @param {string[]|Set<string>|string[][]} [skip]
 * @returns {boolean}
 */
export function acceptRewrite(rewritten, selectors, original, skip) {
	if (typeof rewritten !== "string" || rewritten.trim() === "") return false;
	if (hasUnsupportedShellSyntax(rewritten)) return false;
	if (original !== undefined && (typeof original !== "string" || hasUnsupportedShellSyntax(original))) return false;
	const allow = compileSelectors(selectors);
	const deny = skip === undefined || skip === null ? compileSelectors(DEFAULT_SKIP) : compileSelectors(skip);
	const segments = splitCommandSegments(rewritten);
	let rtkSegments = 0;
	for (const segment of segments) {
		const normalized = normalizeRtkSegment(segment);
		if (normalized === null) {
			// 段里出现 rtk 却不是可识别的调用（如 sudo rtk ...）时保守拒绝整条改写。
			if (containsRtkToken(segment)) return false;
			continue;
		}
		rtkSegments += 1;
		// 双重 rtk 前缀（如 rtk rtk git diff）永远不是合法改写。
		if (isRtkToken(unquote(normalized.tokens[0] ?? ""))) return false;
		if (deny.some((selector) => selectorMatches(selector, normalized))) return false;
		if (isProtectedSegment(normalized)) {
			const originalSimple = original === undefined || (typeof original === "string" && isSimpleCommand(original));
			if (!originalSimple || !isSimpleCommand(rewritten)) return false;
		}
		if (original === undefined) {
			// 没有 original 时无法证明参数里的 rtk 是原文自带，保守拒绝新增的 rtk 参数。
			if (normalized.tokens.slice(1).some((token) => isRtkToken(unquote(token)))) return false;
		}
		if (!allow.some((selector) => selectorMatches(selector, normalized))) return false;
	}
	if (rtkSegments === 0) return false;
	if (original === undefined) return true;
	if (typeof original !== "string") return false;
	if (isPrefixInsertion(original, rewritten)) return true;
	const stripped = stripInjectedGrepFlags(rewritten, original);
	if (stripped !== null && isPrefixInsertion(original, stripped)) return true;
	return isAllowedPythonModulePytestRewrite(original, rewritten);
}

/**
 * P3：RTK 对 npm test 没有改写提案，插件对简单的 npm test / npm run test 手动加 rtk 前缀。
 * 只生成候选，仍必须经过 acceptRewrite 白名单闸门。
 * @param {string} original
 * @returns {string|undefined}
 */
export function manualTestRewrite(original) {
	if (typeof original !== "string" || !isSimpleCommand(original)) return undefined;
	const entries = scanTokens(original);
	const tokens = entries.map((entry) => unquote(entry.token));
	if (tokens.length === 0) return undefined;
	let start = 0;
	while (start < tokens.length && isAssignment(tokens[start])) start += 1;
	if (start >= tokens.length || tokens[start].toLowerCase() !== "npm") return undefined;
	const second = tokens[start + 1]?.toLowerCase();
	const third = tokens[start + 2]?.toLowerCase();
	const isTest = second === "test" || (second === "run" && third === "test");
	if (!isTest) return undefined;
	// 在命令位置插入 rtk，保留前置环境变量赋值与原始引号/空格。
	const insertAt = entries[start].start;
	return `${original.slice(0, insertAt)}rtk ${original.slice(insertAt)}`;
}

export default {
	DEFAULT_COMMANDS,
	DEFAULT_SKIP,
	tokenize,
	compileSelectors,
	acceptRewrite,
	manualTestRewrite,
	isSimpleCommand,
	normalizeRtkSegment,
	classifyRtkRewrite,
	injectGrepSafeFlags,
	stripInjectedGrepFlags,
	isPrefixInsertion,
	grepHasExplicitLimit,
};
