/**
 * dsh-rtk —— 让 dsh 的 shell 命令走一遍 rtk（https://rtk-ai.app）。
 *
 * 为什么需要这个插件：
 *   rtk 省 token 的方式是“把 agent 即将执行的命令改写成 `rtk <命令>`”，
 *   它的 Claude Code / Codex / Cursor 钩子做的就是这件事。dsh 的
 *   `tools/pre-execute` 事件按设计只能 allow/deny、不能改参数
 *   （见 @deepseek-ai/dsh-tools README 的 “deliberately cannot rewrite
 *   exec.arguments”），rtk 也没有 `--agent dsh`，所以 Magpie 的
 *   `magpie library rtk` 只能把 dsh 标成“暂不支持”。
 *
 *   这里补上 dsh 侧缺的那半：包住 `ctx.shell.execute(spec)`，在真正执行
 *   前把命令交给 rtk 自己的改写引擎（`rtk hook opencode <command>`）判一次，
 *   拿到 {"command": "rtk git status"} 就用改写后的命令，否则原样执行。
 *   改写规则、安全边界（管道/复合命令/权限相关一律不猜）全部复用 rtk，
 *   本插件只负责“问一句、换一条”。
 *
 * 安全设计：
 *   - 宿主里任何一步失败（rtk 不在、超时、JSON 不对）都退回原命令，
 *     绝不因为省 token 影响命令本身能否跑。
 *   - 只认白名单里的工具名：把 `ls` / `Get-ChildItem` 之类 PowerShell
 *     语义很强的命令排除掉，避免 `rtk ls` 把对象流变成文本。
 *   - `~/.dsh/rtk/off` 存在即全局旁路（一条文件就能关掉，不需要卸载）。
 *   - 用 ctx.effect 登记还原：插件卸载/热重载时把原方法还回去。
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { appendFile, mkdir, stat, truncate } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_COMMANDS,
	DEFAULT_SKIP,
	acceptRewrite,
	classifyRtkRewrite,
	compileSelectors,
	grepHasExplicitLimit,
	injectGrepSafeFlags,
	isPrefixInsertion,
	manualTestRewrite,
	normalizeRtkSegment,
	tokenize,
} from "./policy.js";
import { wrapGuardedHandle } from "./guard.js";

export { DEFAULT_COMMANDS, DEFAULT_SKIP, acceptRewrite, isPrefixInsertion, tokenize };
/** 0.1.0 兼容导出。 */
export const tokens = tokenize;

/** 插件名（cordis 里显示用）。 */
export const name = "dsh-rtk";

/** 必须等 ctx.shell 就绪后再 apply：改的就是它的 execute。 */
export const inject = ["shell"];

/** 改写结果缓存上限（同一命令在一次会话里会反复出现）。 */
const CACHE_LIMIT = 256;
/** 超过这个长度的命令不碰（多是无头脚本，交给 rtk 猜不划算）。 */
const MAX_COMMAND_LENGTH = 4096;
/** 改写日志的滚动阈值；超过就清空重来，别在用户家目录里堆文件。 */
const LOG_MAX_BYTES = 512 * 1024;

/** cordis 暴露 service 真身的符号：`ctx.shell` 拿到的是它外面的可追踪 Proxy。 */
const CORDIS_ORIGINAL = Symbol.for("cordis.original");

/** 调试探针：config.debug 为真时，把每次 rtk 往返写进 calls.jsonl。 */
let probe = null;

/** 策略指纹 + command → rewritePlan。 */
const cache = new Map();

/**
 * 把配置归一化成内部形状。commands/skip 都编译成选择器 token 数组。
 * commands 为空或缺省时用新默认；skip 缺省用默认，显式 [] 才关闭跳过。
 * @param {object|undefined} raw 插件配置。
 * @returns {{enabled:boolean, rtk:string, commands:string[][], skip:string[][], timeoutMs:number, log:boolean, debug:boolean}}
 */
export function normalizeConfig(raw) {
	const config = raw ?? {};
	const commandsProvided = config.commands instanceof Set
		? config.commands.size > 0
			? [...config.commands]
			: undefined
		: Array.isArray(config.commands)
			? config.commands.length > 0
				? config.commands
				: undefined
			: typeof config.commands === "string" && config.commands !== ""
				? config.commands
				: undefined;
	const skipProvided = config.skip === undefined || config.skip === null
		? undefined
		: config.skip instanceof Set
			? [...config.skip]
			: Array.isArray(config.skip) || typeof config.skip === "string"
				? config.skip
				: undefined;
	const compiledCommands = compileSelectors(commandsProvided ?? DEFAULT_COMMANDS);
	const commands = compiledCommands.length > 0 ? compiledCommands : compileSelectors(DEFAULT_COMMANDS);
	return {
		enabled: config.enabled !== false,
		rtk: typeof config.rtk === "string" && config.rtk !== ""
			? config.rtk
			: process.platform === "win32" ? "rtk.exe" : "rtk",
		commands,
		skip: skipProvided === undefined ? compileSelectors(DEFAULT_SKIP) : compileSelectors(skipProvided),
		timeoutMs: Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
			? config.timeoutMs
			: 2500,
		log: config.log === true,
		debug: config.debug === true,
	};
}

/** 家目录下的 rtk 旁路开关文件路径。 */
function killSwitchPath() {
	return join(homedir(), ".dsh", "rtk", "off");
}

/** 安装/加载痕迹：确认插件真的被宿主 apply 过（排查热加载用）。 */
function markApplied(config) {
	try {
		mkdirSync(join(homedir(), ".dsh", "rtk"), { recursive: true });
		writeFileSync(
			join(homedir(), ".dsh", "rtk", "applied.json"),
			`${JSON.stringify({
				at: new Date().toISOString(),
				pid: process.pid,
				rtk: config.rtk,
				enabled: config.enabled,
				commands: config.commands.length,
				skip: config.skip.length,
				log: config.log,
			}, null, 2)}\n`,
			"utf8",
		);
	} catch {
		// 痕迹文件失败不影响功能
	}
}

/** 改写日志路径。 */
function logPath() {
	return join(homedir(), ".dsh", "rtk", "rewrites.jsonl");
}

/** 受保护命令的恢复事件日志路径（不记录命令输出正文）。 */
function guardLogPath() {
	return join(homedir(), ".dsh", "rtk", "guards.jsonl");
}

/**
 * 问 rtk：这条命令该怎么改写？
 *
 * 用的是 `rtk rewrite`——rtk 自己文档里写的 “single source of truth for hooks”，
 * 比 `rtk hook opencode` 的 JSON 更稳（后者有按工具名返回空 {} 的已知问题）。
 * 退出码语义：
 *   0 / 3 有改写，stdout 是新命令（3 只是“审批交给宿主”，命令本身可用）
 *   1     不改写（没有 rtk 等价物、已被排除、或 $() / 重定向这类不碰的构造）
 *   2     被 deny 规则拦下：必须原样执行，交给 dsh 自己的权限体系
 *
 * 任何异常（rtk 不在、超时、非预期退出码）一律返回 undefined，由调用方退回原命令。
 *
 * @param {string} command 原始命令。
 * @param {{rtk:string, timeoutMs:number}} config 归一化配置。
 * @returns {Promise<string|undefined>} 改写后的命令，或 undefined。
 */
export function askRtk(command, config) {
	return new Promise((resolve) => {
		execFile(
			config.rtk,
			["rewrite", "--", command],
			{ timeout: config.timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 },
			(error, stdout, stderr) => {
				// rtk rewrite 用退出码表达结果，1/2 也会让 execFile 带 error 回来，
				// 所以这里先看退出码，而不是“有没有 error”。
				const code = error === null || error === undefined ? 0 : Number(error.code);
				probe?.({ at: new Date().toISOString(), pid: process.pid, cmd: command, code: Number.isNaN(code) ? String(error?.code) : code, err: String(error?.message ?? "").slice(0, 300), out: String(stdout ?? "").trim().slice(0, 300), stderr: String(stderr ?? "").trim().slice(0, 300) });
				if (code !== 0 && code !== 3) {
					resolve(undefined);
					return;
				}
				const rewritten = String(stdout ?? "").trim();
				if (rewritten === "") {
					resolve(undefined);
					return;
				}
				resolve(rewritten);
			},
		);
	});
}

/**
 * 形状检查：多行脚本、子表达式、反引号一律不碰。
 * @param {string} command 原始命令。
 * @returns {boolean} 是否值得问 rtk。
 */
function looksRewritable(command) {
	if (command.trim() === "" || command.length > MAX_COMMAND_LENGTH) return false;
	if (/[\r\n`]/.test(command)) return false;
	if (/\$\(/.test(command)) return false;
	// 已是 rtk 命令（含环境变量/command/env 前缀）不再二次包装。
	if (normalizeRtkSegment(command) !== null) return false;
	return true;
}

/**
 * 从 RTK/手动候选生成执行计划。
 * @param {string} command 原始命令。
 * @param {string|undefined} rawCandidate rtk 提案或手动候选。
 * @param {ReturnType<typeof normalizeConfig>} config 归一化配置。
 * @returns {{command:string,guarded:boolean,grep:boolean,original:string,candidate:string|undefined,reason:string}}
 */
function planFromCandidate(command, rawCandidate, config) {
	const original = command;
	let candidate = rawCandidate;
	let reason = "rtk";
	if (candidate === undefined || candidate.trim() === command.trim()) {
		const manual = manualTestRewrite(command);
		if (manual === undefined || manual.trim() === command.trim()) {
			return { command, guarded: false, grep: false, original, candidate: rawCandidate, reason: "no-candidate" };
		}
		candidate = manual;
		reason = "manual-test";
	}
	if (!acceptRewrite(candidate, config.commands, command, config.skip)) {
		return { command, guarded: false, grep: false, original, candidate, reason: "rejected" };
	}
	const classification = classifyRtkRewrite(candidate);
	let final = candidate;
	let guarded = classification.guarded;
	if (classification.grep && !grepHasExplicitLimit(command)) {
		const injection = injectGrepSafeFlags(candidate);
		if (!injection.injected) {
			return { command, guarded: false, grep: true, original, candidate, reason: "injection-failed" };
		}
		final = injection.command;
		guarded = true;
	} else if (classification.grep) {
		// 用户显式给出 --max/--max-len：不注入、不自动恢复。
		guarded = false;
	}
	return { command: final, guarded, grep: classification.grep, original, candidate, reason };
}

/** 缓存键只包含真正影响策略/提案的配置，日志开关变化不影响计划。 */
function policyFingerprint(config) {
	return JSON.stringify({
		rtk: config.rtk,
		commands: config.commands,
		skip: config.skip,
		timeoutMs: config.timeoutMs,
	});
}

/**
 * 生成一条命令的执行计划：调用 RTK、必要时手动 npm test 前缀、按策略验收、
 * 为受保护 grep 注入安全参数（显式 --max/--max-len 除外），并缓存计划。
 * @param {string} command 原始命令。
 * @param {ReturnType<typeof normalizeConfig>|object} rawConfig 归一化配置或原始配置。
 * @param {string} logFile 改写日志路径。
 * @returns {Promise<{command:string,guarded:boolean,grep:boolean,original:string,candidate:string|undefined,reason:string}>}
 */
export async function rewritePlan(command, rawConfig, logFile) {
	const config = normalizeConfig(rawConfig);
	if (!looksRewritable(command)) {
		return {
			command,
			guarded: false,
			grep: false,
			original: command,
			candidate: undefined,
			reason: "not-rewritable",
		};
	}
	const key = `${policyFingerprint(config)}\u0000${command}`;
	const hit = cache.get(key);
	if (hit !== undefined) {
		// 命中缓存也要记一笔：审计日志里不该少了“实际被改写过”的调用。
		if (config.log && hit.command !== command) {
			await appendLog(logFile, { at: new Date().toISOString(), from: command, to: hit.command, cached: true });
		}
		return hit;
	}
	const candidate = await askRtk(command, config);
	const plan = planFromCandidate(command, candidate, config);
	cache.set(key, plan);
	if (cache.size > CACHE_LIMIT) {
		const oldest = cache.keys().next();
		if (!oldest.done) cache.delete(oldest.value);
	}
	if (config.log && plan.command !== command) {
		await appendLog(logFile, { at: new Date().toISOString(), from: command, to: plan.command });
	}
	return plan;
}

/**
 * 拿一条命令的最终执行文本：能改写就改写，否则原样返回（0.1.0 兼容 API）。
 * @param {string} command 原始命令。
 * @param {ReturnType<typeof normalizeConfig>|object} config 归一化配置或原始配置。
 * @param {string} logFile 日志路径。
 * @returns {Promise<string>} 真正要执行的命令。
 */
export async function rewriteCommand(command, config, logFile) {
	return (await rewritePlan(command, config, logFile)).command;
}

/**
 * 追加一行改写记录（超过阈值就先清空）。
 * @param {string} logFile 日志文件。
 * @param {object} record 记录内容。
 * @returns {Promise<void>} 写完即返回，失败静默。
 */
async function appendLog(logFile, record) {
	try {
		await mkdir(join(homedir(), ".dsh", "rtk"), { recursive: true });
		const info = await stat(logFile).catch(() => undefined);
		if (info !== undefined && info.size > LOG_MAX_BYTES) await truncate(logFile, 0);
		await appendFile(logFile, `${JSON.stringify(record)}\n`, "utf8");
	} catch {
		// 日志只是旁证，不能影响命令执行
	}
}

/**
 * cordis 插件入口：包住 ctx.shell.execute。
 *
 * 注意 cordis 的服务访问模型：`ctx.shell` 每次访问都返回一个新的可追踪
 * Proxy（真正的方法挂在同一个 service 实例上）。所以：
 *   - 不能拿 `ctx.shell === ctx.shell` 判断同一个对象，也不能用实例身份做冒烟测试；
 *   - 补丁要打到 Proxy 后面的那个 service 实例上（`Symbol.for("cordis.original")`），
 *     否则只改了当前这一个 Proxy 的影子属性；
 *   - 调用原方法时必须显式 `.call(target, spec)`，别依赖 this。
 *
 * @param {import("@deepseek-ai/cordis").Context} ctx 插件上下文。
 * @param {object|undefined} raw 插件配置。
 */
export function apply(ctx, raw) {
	const config = normalizeConfig(raw);
	markApplied(config);
	if (!config.enabled) return;

	const shell = ctx.shell;
	if (shell === undefined || shell === null) {
		ctx.logger?.warn?.("dsh-rtk: ctx.shell is unavailable; rtk stays off");
		return;
	}

	const target = shell[CORDIS_ORIGINAL] ?? shell;
	const original = target.execute;
	if (typeof original !== "function") {
		ctx.logger?.warn?.("dsh-rtk: ctx.shell has no execute(); rtk stays off");
		return;
	}
	const logFile = logPath();
	const guardsFile = guardLogPath();
	const callsFile = join(homedir(), ".dsh", "rtk", "calls.jsonl");
	probe = config.debug ? (record) => { void appendLog(callsFile, record); } : null;

	const wrapped = async function executeWithRtk(spec) {
		if (config.debug) await appendLog(callsFile, { at: new Date().toISOString(), pid: process.pid, cmd: spec?.command });
		if (existsSync(killSwitchPath()) || process.env.DSH_RTK === "off") return original.call(target, spec);
		const command = spec?.command;
		if (typeof command !== "string") return original.call(target, spec);
		let plan;
		try {
			plan = await rewritePlan(command, config, logFile);
		} catch {
			plan = {
				command,
				guarded: false,
				grep: false,
				original: command,
				candidate: undefined,
				reason: "error",
			};
		}
		if (plan.command === command) return original.call(target, spec);
		const effectiveSpec = { ...spec, command: plan.command };
		const handle = await original.call(target, effectiveSpec);
		if (!plan.guarded) return handle;
		try {
			return wrapGuardedHandle(handle, {
				rtk: config.rtk,
				timeoutMs: config.timeoutMs,
				isGrep: plan.grep === true,
				cwd: effectiveSpec.workdir ?? spec?.workdir ?? process.cwd(),
				// recall 是本地只读查询；沿用原命令的普通环境覆盖，并保留进程环境（HOME/PATH）。
				env: { ...process.env, ...(effectiveSpec.env ?? {}) },
				onResult: config.log
					? (event) => {
						void appendLog(guardsFile, {
							at: new Date().toISOString(),
							from: command,
							effective: plan.command,
							...event,
						});
					}
					: undefined,
				rerunOriginal: plan.grep === true
					? () => original.call(target, { ...spec, command })
					: undefined,
			});
		} catch {
			// 恢复层自身出问题也不能影响原命令句柄。
			return handle;
		}
	};

	target.execute = wrapped;
	ctx.effect(() => () => {
		if (target.execute === wrapped) target.execute = original;
	});
}

export default { name, inject, apply };
