/**
 * dsh-rtk 的恢复层：在受保护的 RTK 命令输出里发现 recall 提示后，
 * 用 `rtk recall <hash> --full` 取回完整 stdout 并替换返回给模型的内容。
 * 0.3 起，受保护 grep 的恢复文本会先经过结构化折叠（lib/fold.js），
 * 保留首末锚点与唯一行、折叠重复模板，并附上可下钻的 recall 句柄；
 * 折叠无收益或失败时回退完整原文。
 *
 * 设计要点：
 *   - 只改 stdout.text；退出码、stderr、超时/取消分类等原样保留。
 *   - 后台进程用 observed.stdout 交付恢复后的全文，且在恢复完成前不交付 stdout；
 *     done 也会等到恢复结束，保证 job 的最终排空拿到的不是截断版。
 *   - 恢复失败不抛异常、不改退出码；grep 可由调用方提供 rerunOriginal 做一次只读回退。
 */
import { execFile } from "node:child_process";
import { injectGrepSafeFlags } from "./policy.js";
import { foldGrepOutput } from "./fold.js";

export { injectGrepSafeFlags };

const RECALL_RE = /\brtk\s+recall\s+([0-9a-f]+)\b/gi;
const DEFAULT_TIMEOUT_MS = 2500;
const MAX_RECALL_BUFFER = 32 * 1024 * 1024;

/**
 * 从输出文本中提取 `rtk recall <hash>` 提示里的 hash，去重并保持出现顺序。
 * @param {string} text
 * @returns {string[]}
 */
export function extractRecallHashes(text) {
	if (typeof text !== "string" || text === "") return [];
	const seen = new Set();
	const hashes = [];
	for (const match of text.matchAll(RECALL_RE)) {
		const hash = match[1];
		const key = hash.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		hashes.push(hash);
	}
	return hashes;
}

function toText(value) {
	if (typeof value === "string") return value;
	if (Buffer.isBuffer(value)) return value.toString("utf8");
	if (value === undefined || value === null) return "";
	return String(value);
}

/**
 * 逐个执行 `rtk recall <hash> --full`。单个 hash 失败只记入 errors，不抛出、不阻塞其他 hash。
 * @param {{
 *   rtk:string,
 *   hashes:string[],
 *   cwd:string,
 *   timeoutMs:number,
 *   env?:Record<string,string>,
 *   execFileImpl?:Function,
 * }} options
 * @returns {Promise<{text:{hash:string,text:string}[],errors:string[]}>}
 */
export async function recoverViaRecall(options = {}) {
	const { rtk, hashes, cwd, env, execFileImpl } = options;
	const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
		? options.timeoutMs
		: DEFAULT_TIMEOUT_MS;
	const result = { text: [], errors: [] };
	if (!Array.isArray(hashes) || hashes.length === 0) return result;
	const impl = typeof execFileImpl === "function" ? execFileImpl : execFile;
	const file = typeof rtk === "string" && rtk !== "" ? rtk : "rtk";
	const workdir = typeof cwd === "string" && cwd !== "" ? cwd : process.cwd();
	for (const hash of hashes) {
		const args = ["recall", String(hash), "--full"];
		const execOptions = {
			cwd: workdir,
			timeout: timeoutMs,
			windowsHide: true,
			maxBuffer: MAX_RECALL_BUFFER,
		};
		if (env !== undefined) execOptions.env = env;
		try {
			const output = await new Promise((resolve, reject) => {
				let settled = false;
				const finish = (error, stdout) => {
					if (settled) return;
					settled = true;
					if (error) reject(error);
					else resolve(toText(stdout));
				};
				try {
					const returned = impl(file, args, execOptions, (error, stdout) => finish(error, stdout));
					// 兼容传入 promisified execFile 的注入实现。
					if (returned !== null && typeof returned === "object" && typeof returned.then === "function") {
						returned.then(
							(value) => {
								if (settled) return;
								settled = true;
								resolve(value !== null && typeof value === "object" && "stdout" in value ? toText(value.stdout) : toText(value));
							},
							(error) => finish(error),
						);
					}
				} catch (error) {
					finish(error);
				}
			});
			result.text.push({ hash: String(hash), text: output });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			result.errors.push(`${String(hash)}: ${message}`);
		}
	}
	return result;
}

/**
 * 对受保护 grep 的 recall 全文做结构化折叠，并保留可下钻的 recall 句柄。
 * 无收益、异常或结果反而更长时回退完整原文。
 * @param {string} full
 * @param {string[]} hashes
 * @returns {{text:string, folded:boolean}}
 */
export function foldRecoveredGrep(full, hashes) {
	if (typeof full !== "string" || full === "") return { text: full, folded: false };
	try {
		const folded = foldGrepOutput(full);
		if (typeof folded !== "string" || folded === "") return { text: full, folded: false };
		const hints = Array.isArray(hashes) && hashes.length > 0
			? hashes.map((hash) => `[full output: rtk recall ${hash} --full]`).join("\n")
			: "";
		const text = `${folded.replace(/\n+$/, "")}${hints === "" ? "" : `\n${hints}`}\n`;
		if (Buffer.byteLength(text, "utf8") >= Buffer.byteLength(full, "utf8")) {
			return { text: full, folded: false };
		}
		return { text, folded: true };
	} catch {
		return { text: full, folded: false };
	}
}

/**
 * 包装受保护的 ShellExecution：result() 与后台 observed.stdout 都交付恢复后的 stdout。
 * @param {import("@deepseek-ai/dsh-shell").ShellExecution} handle
 * @param {{
 *   rtk:string,
 *   timeoutMs:number,
 *   isGrep?:boolean,
 *   cwd?:string,
 *   env?:Record<string,string>,
 *   onResult?:(event:{recovered:boolean,recallHashes:string[],recoveredBytes:number,deliveredBytes?:number,folded?:boolean,reason?:string})=>void,
 *   recoverImpl?:(args:{rtk:string,hashes:string[],cwd:string,timeoutMs:number,env?:Record<string,string>})=>Promise<{text:{hash:string,text:string}[],errors:string[]}>,
 *   rerunOriginal?:()=>Promise<import("@deepseek-ai/dsh-shell").ShellExecution>,
 * }} options
 * @returns {import("@deepseek-ai/dsh-shell").ShellExecution}
 */
export function wrapGuardedHandle(handle, options = {}) {
	const target = handle;
	const isGrep = options.isGrep === true;
	const rtk = typeof options.rtk === "string" && options.rtk !== "" ? options.rtk : "rtk";
	const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
		? options.timeoutMs
		: DEFAULT_TIMEOUT_MS;
	const cwd = typeof options.cwd === "string" && options.cwd !== "" ? options.cwd : process.cwd();
	const env = options.env;
	const recoverImpl = typeof options.recoverImpl === "function" ? options.recoverImpl : recoverViaRecall;
	const rerunOriginal = typeof options.rerunOriginal === "function" ? options.rerunOriginal : undefined;
	const onResult = typeof options.onResult === "function" ? options.onResult : undefined;

	let settled = false;
	let recovered = false;
	let recoveredText;
	let fallbackDelivered = false;
	let fallbackResult;
	let fallbackStatus;
	let modelResult;
	let rawOutcome;

	// 立即挂上处理函数，避免 result() 的基础设施拒绝变成未处理拒绝。
	const rawOutcomePromise = Promise.resolve().then(() => target.result()).then(
		(value) => ({ ok: true, value }),
		(error) => ({ ok: false, error }),
	);

	const emit = (event) => {
		if (onResult === undefined) return;
		try {
			onResult(event);
		} catch {
			// 日志回调失败不能影响命令结果
		}
	};

	const guardPromise = (async () => {
		try {
			await Promise.resolve(target.done).catch(() => undefined);
			rawOutcome = await rawOutcomePromise;
			if (rawOutcome.ok !== true) {
				settled = true;
				emit({ recovered: false, recallHashes: [], recoveredBytes: 0, reason: "result-error" });
				return;
			}
			modelResult = rawOutcome.value;
			const rawText = typeof modelResult?.stdout?.text === "string" ? modelResult.stdout.text : "";
			const hashes = extractRecallHashes(rawText);
			if (hashes.length === 0) {
				settled = true;
				emit({ recovered: false, recallHashes: [], recoveredBytes: 0, reason: "no-recall-hint" });
				return;
			}
			let recall;
			try {
				const args = { rtk, hashes, cwd, timeoutMs };
				if (env !== undefined) args.env = env;
				recall = await recoverImpl(args);
			} catch (error) {
				recall = { text: [], errors: [error instanceof Error ? error.message : String(error)] };
			}
			const entries = Array.isArray(recall?.text) ? recall.text : [];
			const errors = Array.isArray(recall?.errors) ? recall.errors : ["invalid recall result"];
			const byHash = new Map();
			for (const entry of entries) {
				if (entry !== null && typeof entry === "object" && typeof entry.hash === "string" && typeof entry.text === "string") {
					byHash.set(entry.hash.toLowerCase(), entry.text);
				}
			}
			const complete = errors.length === 0 && hashes.every((hash) => byHash.has(hash.toLowerCase()));
			if (!complete) {
				// recall 失败：对受保护 grep 在 guard 生命周期内跑一次原命令，
				// 让结果同时进入 result() 和后台/前台 job 使用的 observed 流。
				if (isGrep && rerunOriginal !== undefined) {
					try {
						const rerunHandle = await rerunOriginal();
						const rerunResult = await rerunHandle.result();
						if (rerunResult !== null && typeof rerunResult === "object") {
							fallbackDelivered = true;
							fallbackResult = rerunResult;
							fallbackStatus = typeof rerunHandle.status === "string" && rerunHandle.status !== "running"
								? rerunHandle.status
								: rerunResult.exitCode === null && (rerunResult.signal !== null || rerunResult.timedOut || rerunResult.aborted)
									? "killed"
									: "completed";
							modelResult = rerunResult;
						}
					} catch {
						// 回退也失败：保留原 RTK 结果与退出码。
					}
				}
				settled = true;
				emit({ recovered: false, recallHashes: hashes, recoveredBytes: 0, reason: "recall-failed" });
				return;
			}
			let full = "";
			for (const hash of hashes) {
				const part = byHash.get(hash.toLowerCase()) ?? "";
				if (full.length > 0 && part.length > 0 && !full.endsWith("\n")) full += "\n";
				full += part;
			}
			const base = rawOutcome.value;
			recovered = true;
			const delivered = isGrep ? foldRecoveredGrep(full, hashes) : { text: full, folded: false };
			recoveredText = delivered.text;
			modelResult = {
				...base,
				stdout: { ...(base?.stdout ?? {}), text: delivered.text },
			};
			settled = true;
			emit({
				recovered: true,
				recallHashes: hashes,
				recoveredBytes: Buffer.byteLength(full, "utf8"),
				deliveredBytes: Buffer.byteLength(delivered.text, "utf8"),
				folded: delivered.folded,
			});
		} catch {
			// guard 自身异常也按“保持原结果”处理；只有原始 result 已成功时才有可交付内容。
			if (rawOutcome !== undefined && rawOutcome.ok === true && modelResult === undefined) {
				modelResult = rawOutcome.value;
			}
			settled = true;
			emit({ recovered: false, recallHashes: [], recoveredBytes: 0, reason: "guard-error" });
		}
	})();

	const donePromise = Promise.resolve(target.done)
		.catch(() => undefined)
		.then(() => guardPromise)
		.then(() => undefined, () => undefined);

	let wrappedResultPromise;
	const result = () => {
		if (wrappedResultPromise !== undefined) return wrappedResultPromise;
		wrappedResultPromise = (async () => {
			await guardPromise;
			if (rawOutcome === undefined || rawOutcome.ok !== true) {
				if (rawOutcome !== undefined) throw rawOutcome.error;
				throw new Error("dsh-rtk: shell result unavailable");
			}
			return modelResult ?? rawOutcome.value;
		})();
		return wrappedResultPromise;
	};

	const normalizeOffset = (value) => {
		const number = Number(value);
		return Number.isFinite(number) && number > 0 ? Math.trunc(number) : 0;
	};
	const emptyReader = {
		readFrom(fromByte) {
			return { text: "", nextOffset: normalizeOffset(fromByte), lossy: false };
		},
	};
	const virtualRead = (text, lossy, spillPath, fromByte) => {
		const from = normalizeOffset(fromByte);
		const buf = Buffer.from(text ?? "", "utf8");
		const result = {
			text: from >= buf.length ? "" : buf.subarray(from).toString("utf8"),
			nextOffset: Math.max(from, buf.length),
			lossy: lossy === true,
		};
		if (spillPath !== undefined) result.spillPath = spillPath;
		return result;
	};
	const stdoutReader = {
		readFrom(fromByte) {
			const from = normalizeOffset(fromByte);
			if (!settled) {
				// 运行中/恢复中不交付 stdout，保持调用方偏移不前进。
				return { text: "", nextOffset: from, lossy: false };
			}
			if (recovered) {
				return virtualRead(recoveredText, false, undefined, from);
			}
			if (fallbackDelivered) {
				const stream = fallbackResult?.stdout ?? {};
				return virtualRead(stream.text, stream.truncated, stream.spillPath, from);
			}
			const rawStdout = target.observed?.stdout;
			if (rawStdout !== undefined && typeof rawStdout.readFrom === "function") {
				return rawStdout.readFrom(fromByte);
			}
			return { text: "", nextOffset: from, lossy: false };
		},
	};
	const stderrReader = {
		readFrom(fromByte) {
			const from = normalizeOffset(fromByte);
			if (isGrep && !settled) {
				// 受保护 grep 的 stderr 也要等 recall/回退结论，避免先送 RTK stderr 再送重跑 stderr。
				return { text: "", nextOffset: from, lossy: false };
			}
			if (fallbackDelivered) {
				const stream = fallbackResult?.stderr ?? {};
				return virtualRead(stream.text, stream.truncated, stream.spillPath, from);
			}
			const rawStderr = target.observed?.stderr;
			if (rawStderr !== undefined && typeof rawStderr.readFrom === "function") {
				return rawStderr.readFrom(fromByte);
			}
			return { text: "", nextOffset: from, lossy: false };
		},
	};
	const observed = {
		get stdout() {
			return stdoutReader;
		},
		get stderr() {
			return target.observed?.stderr !== undefined ? stderrReader : emptyReader;
		},
	};

	return new Proxy(target, {
		get(t, property) {
			if (property === "result") return result;
			if (property === "done") return donePromise;
			if (property === "observed") return observed;
			if (fallbackDelivered) {
				if (property === "status") return fallbackStatus;
				if (property === "exitCode") return fallbackResult.exitCode ?? null;
				if (property === "signal") return fallbackResult.signal ?? null;
				if (property === "sandbox" && fallbackResult.sandbox !== undefined) return fallbackResult.sandbox;
			}
			const value = Reflect.get(t, property, t);
			if (typeof value === "function") return value.bind(t);
			return value;
		},
	});
}

export default { extractRecallHashes, recoverViaRecall, foldRecoveredGrep, wrapGuardedHandle, injectGrepSafeFlags };
