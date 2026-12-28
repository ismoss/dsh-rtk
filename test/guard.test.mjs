/**
 * 0.2 恢复层/受保护 ShellExecution 包装器测试（不调用真实 rtk）。
 * 跑法：node test/guard.test.mjs
 */
import assert from "node:assert/strict";
import {
	extractRecallHashes,
	injectGrepSafeFlags,
	recoverViaRecall,
	wrapGuardedHandle,
} from "../lib/guard.js";

let failed = 0;
async function test(name, fn) {
	try {
		await fn();
		console.log(`PASS  ${name}`);
	} catch (error) {
		failed += 1;
		console.log(`FAIL  ${name}`);
		console.log(String(error?.stack ?? error).split("\n").slice(0, 10).join("\n"));
	}
}

function deferred() {
	let resolve;
	let reject;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function readerFor(text) {
	return {
		readFrom(fromByte) {
			const buf = Buffer.from(text, "utf8");
			const raw = Number.isFinite(fromByte) ? Math.trunc(fromByte) : 0;
			const from = Math.max(0, Math.min(raw, buf.length));
			return {
				text: buf.subarray(from).toString("utf8"),
				nextOffset: buf.length,
				lossy: false,
			};
		},
	};
}

/** 最小假 ShellExecution：真实模拟 done/result/observed/status/kill 的时序。 */
function makeHandle({ stdout = "", stderr = "", exitCode = 0 } = {}) {
	const completion = deferred();
	let resultPromise;
	let readOutputCalls = 0;
	const handle = {
		status: "running",
		exitCode: null,
		signal: null,
		done: completion.promise.then(() => undefined),
		observed: { stdout: readerFor(stdout), stderr: readerFor(stderr) },
		readOutput() {
			readOutputCalls += 1;
			return { delta: stdout, lossy: false };
		},
		kill() {
			if (handle.status !== "running") return false;
			handle.status = "killed";
			handle.exitCode = null;
			completion.resolve();
			return true;
		},
		result() {
			if (resultPromise === undefined) {
				resultPromise = completion.promise.then(() => ({
					exitCode: handle.exitCode,
					signal: null,
					timedOut: false,
					aborted: false,
					timeoutMs: 1000,
					stdout: { text: stdout, truncated: false },
					stderr: { text: stderr, truncated: false },
				}));
			}
			return resultPromise;
		},
		finish(code = exitCode) {
			if (handle.status === "running") {
				handle.status = "completed";
				handle.exitCode = code;
			}
			completion.resolve();
		},
		get readOutputCalls() {
			return readOutputCalls;
		},
	};
	return handle;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
const baseOptions = { rtk: "/fake/rtk", timeoutMs: 1234, isGrep: false, cwd: "/tmp/work" };

await test("extractRecallHashes 提取、去重并保持顺序", () => {
	const text = [
		"line",
		"[full output: rtk recall 7cd9d90721a9a449]",
		"[+229 hidden: rtk recall b587750f9656d354]",
		"again rtk recall 7cd9d90721a9a449",
		"rtk recall not-a-hash",
	].join("\n");
	assert.deepEqual(extractRecallHashes(text), ["7cd9d90721a9a449", "b587750f9656d354"]);
	assert.deepEqual(extractRecallHashes("nothing here"), []);
	assert.deepEqual(extractRecallHashes(""), []);
});

await test("recoverViaRecall 逐个调用 rtk recall <hash> --full 并返回原文", async () => {
	const calls = [];
	const execFileImpl = (file, args, options, callback) => {
		calls.push({ file, args, options });
		const hash = args[1];
		callback(null, `FULL-${hash}\n`, "");
	};
	const result = await recoverViaRecall({
		rtk: "/fake/rtk",
		hashes: ["aaaa1111", "bbbb2222"],
		cwd: "/tmp/work",
		timeoutMs: 4321,
		env: { PATH: "/bin", HOME: "/tmp/home" },
		execFileImpl,
	});
	assert.deepEqual(result, {
		text: [
			{ hash: "aaaa1111", text: "FULL-aaaa1111\n" },
			{ hash: "bbbb2222", text: "FULL-bbbb2222\n" },
		],
		errors: [],
	});
	assert.equal(calls.length, 2);
	for (const call of calls) {
		assert.equal(call.file, "/fake/rtk");
		assert.deepEqual(call.args.slice(0, 1), ["recall"]);
		assert.equal(call.args[1], call.args[1]);
		assert.equal(call.args[1] === "aaaa1111" || call.args[1] === "bbbb2222", true);
		assert.deepEqual(call.args.slice(2), ["--full"]);
		assert.equal(call.options.cwd, "/tmp/work");
		assert.equal(call.options.timeout, 4321);
		assert.equal(call.options.windowsHide, true);
		assert.equal(call.options.maxBuffer > 1024 * 1024, true);
		assert.deepEqual(call.options.env, { PATH: "/bin", HOME: "/tmp/home" });
	}
});

await test("recoverViaRecall 失败只记 errors，不抛异常、不阻塞后续 hash", async () => {
	const execFileImpl = (file, args, options, callback) => {
		if (args[1] === "bad") callback(new Error("no matching entry"), "", "");
		else callback(null, "OK\n", "");
	};
	const result = await recoverViaRecall({
		rtk: "rtk",
		hashes: ["bad", "good"],
		cwd: "/tmp",
		timeoutMs: 100,
		execFileImpl,
	});
	assert.deepEqual(result.text, [{ hash: "good", text: "OK\n" }]);
	assert.equal(result.errors.length, 1);
	assert.match(result.errors[0], /bad|no matching entry/);
});

await test("recoverViaRecall 同步异常/空 hashes 也不抛出", async () => {
	const empty = await recoverViaRecall({
		rtk: "rtk",
		hashes: [],
		cwd: "/tmp",
		timeoutMs: 100,
		execFileImpl: () => {
			throw new Error("should not be called");
		},
	});
	assert.deepEqual(empty, { text: [], errors: [] });
	const thrown = await recoverViaRecall({
		rtk: "rtk",
		hashes: ["abc123"],
		cwd: "/tmp",
		timeoutMs: 100,
		execFileImpl: () => {
			throw new Error("spawn failed");
		},
	});
	assert.deepEqual(thrown.text, []);
	assert.equal(thrown.errors.length, 1);
	assert.match(thrown.errors[0], /spawn failed/);
});

await test("无 recall 提示时原样返回 result，且不调用 recoverImpl", async () => {
	const handle = makeHandle({ stdout: "hello\n", stderr: "warn\n", exitCode: 7 });
	let recoverCalls = 0;
	const events = [];
	const wrapped = wrapGuardedHandle(handle, {
		...baseOptions,
		recoverImpl: async () => {
			recoverCalls += 1;
			return { text: [], errors: [] };
		},
		onResult: (event) => events.push(event),
	});
	handle.finish();
	const result = await wrapped.result();
	assert.equal(result.stdout.text, "hello\n");
	assert.equal(result.stderr.text, "warn\n");
	assert.equal(result.exitCode, 7);
	assert.equal(recoverCalls, 0);
	assert.equal(events.length, 1);
	assert.equal(events[0].recovered, false);
	assert.deepEqual(events[0].recallHashes, []);
	assert.equal(events[0].recoveredBytes, 0);
	assert.equal(events[0].reason, "no-recall-hint");
});

await test("recall 成功替换 stdout，保留 exitCode/stderr，并记录恢复事件", async () => {
	const hash = "7cd9d90721a9a449";
	const raw = `partial output\n[full output: rtk recall ${hash}]\n`;
	const full = "第一行\nfull line two\n";
	const handle = makeHandle({ stdout: raw, stderr: "stderr stays\n", exitCode: 2 });
	let recoverArgs;
	const events = [];
	const wrapped = wrapGuardedHandle(handle, {
		...baseOptions,
		isGrep: true,
		recoverImpl: async (args) => {
			recoverArgs = args;
			return { text: [{ hash, text: full }], errors: [] };
		},
		onResult: (event) => events.push(event),
	});
	handle.finish();
	const result = await wrapped.result();
	assert.equal(result.stdout.text, full);
	assert.equal(result.stderr.text, "stderr stays\n");
	assert.equal(result.exitCode, 2);
	assert.deepEqual(recoverArgs, {
		rtk: "/fake/rtk",
		hashes: [hash],
		cwd: "/tmp/work",
		timeoutMs: 1234,
	});
	assert.equal(events.length, 1);
	assert.equal(events[0].recovered, true);
	assert.deepEqual(events[0].recallHashes, [hash]);
	assert.equal(events[0].recoveredBytes, Buffer.byteLength(full, "utf8"));
	assert.equal(events[0].deliveredBytes, Buffer.byteLength(full, "utf8"));
	assert.equal(events[0].folded, false);
	assert.equal("reason" in events[0], false);
});

await test("grep recall 成功：折叠重复行、保留锚点与 recall 下钻句柄", async () => {
	const hash = "7cd9d90721a9a449";
	const raw = `254 matches in 1 files:\n[+229 hidden: rtk recall ${hash}]\n`;
	const rows = [];
	for (let i = 1; i <= 8; i += 1) {
		rows.push(
			`logs/build.log:${100 + i}:2026-03-14T08:00:0${i}.000Z INFO  [ci] heartbeat elapsedSec=${i * 2} stage=test activeJobs=1 queueDepth=0`,
		);
	}
	rows.push("logs/build.log:200:2026-03-14T08:01:27.040Z INFO  [ci] build finished at 2026-03-14T08:03:24.480Z");
	const full = `${rows.join("\n")}\n`;
	const handle = makeHandle({ stdout: raw, stderr: "stderr stays\n", exitCode: 1 });
	const events = [];
	const wrapped = wrapGuardedHandle(handle, {
		...baseOptions,
		isGrep: true,
		recoverImpl: async () => ({ text: [{ hash, text: full }], errors: [] }),
		onResult: (event) => events.push(event),
	});
	handle.finish();
	const result = await wrapped.result();
	assert.match(result.stdout.text, /\[fold x8 logs\/build\.log L101-L108\]/);
	assert.match(result.stdout.text, /elapsedSec=\{2\.\.16 step 2\}/);
	assert.match(result.stdout.text, /build finished at 2026-03-14T08:03:24\.480Z/);
	assert.match(result.stdout.text, new RegExp(`\\[full output: rtk recall ${hash} --full\\]`));
	assert.equal(result.stderr.text, "stderr stays\n");
	assert.equal(result.exitCode, 1);
	assert.equal(events.length, 1);
	assert.equal(events[0].recovered, true);
	assert.equal(events[0].folded, true);
	assert.equal(events[0].recoveredBytes, Buffer.byteLength(full, "utf8"));
	assert.equal(events[0].deliveredBytes, Buffer.byteLength(result.stdout.text, "utf8"));
	assert.ok(events[0].deliveredBytes < events[0].recoveredBytes);
	assert.equal(wrapped.observed.stdout.readFrom(0).text, result.stdout.text);
});

await test("pytest 等其他受保护命令 recall 成功不折叠，保持完整恢复文本", async () => {
	const hash = "aaaa1111";
	const rows = [];
	for (let i = 1; i <= 8; i += 1) {
		rows.push(`tests/test_retry.py:${i}:FAILED test_case_${i} - AssertionError: expected=${i} actual=0`);
	}
	const full = `${rows.join("\n")}\n`;
	const handle = makeHandle({ stdout: `partial rtk recall ${hash}\n` });
	const events = [];
	const wrapped = wrapGuardedHandle(handle, {
		...baseOptions,
		isGrep: false,
		recoverImpl: async () => ({ text: [{ hash, text: full }], errors: [] }),
		onResult: (event) => events.push(event),
	});
	handle.finish();
	const result = await wrapped.result();
	assert.equal(result.stdout.text, full);
	assert.equal(events[0].recovered, true);
	assert.equal(events[0].folded, false);
	assert.equal(events[0].deliveredBytes, events[0].recoveredBytes);
});

await test("多个 recall 提示按顺序合并全文；重复 hash 去重", async () => {
	const handle = makeHandle({
		stdout: "A\nrtk recall aaaa1111\nB rtk recall bbbb2222\nagain rtk recall aaaa1111",
	});
	let seen;
	const wrapped = wrapGuardedHandle(handle, {
		...baseOptions,
		isGrep: true,
		recoverImpl: async (args) => {
			seen = args.hashes;
			return {
				text: [
					{ hash: "aaaa1111", text: "FULL-A\n" },
					{ hash: "bbbb2222", text: "FULL-B\n" },
				],
				errors: [],
			};
		},
	});
	handle.finish();
	const result = await wrapped.result();
	assert.deepEqual(seen, ["aaaa1111", "bbbb2222"]);
	assert.equal(result.stdout.text, "FULL-A\nFULL-B\n");
});

await test("recall 失败: 非 grep 不重跑，exitCode/stdout 保持不变", async () => {
	const hash = "deadbeef1234";
	const raw = `truncated\n[full output: rtk recall ${hash}]\n`;
	const handle = makeHandle({ stdout: raw, exitCode: 3 });
	let rerunCalls = 0;
	const events = [];
	const wrapped = wrapGuardedHandle(handle, {
		...baseOptions,
		isGrep: false,
		recoverImpl: async () => ({ text: [], errors: ["missing"] }),
		rerunOriginal: async () => {
			rerunCalls += 1;
			return makeHandle({ stdout: "should not happen\n" });
		},
		onResult: (event) => events.push(event),
	});
	handle.finish();
	await wrapped.done;
	assert.equal(rerunCalls, 0, "非 grep 在 guard 生命周期不得重跑");
	const result = await wrapped.result();
	assert.equal(result.exitCode, 3);
	assert.equal(result.stdout.text, raw);
	assert.equal(rerunCalls, 0);
	assert.equal(events[0].recovered, false);
	assert.equal(events[0].reason, "recall-failed");
	assert.deepEqual(events[0].recallHashes, [hash]);
	assert.equal(events[0].recoveredBytes, 0);
});

await test("recall 失败: grep 在 guard 生命周期回退原命令一次，result 缓存", async () => {
	const hash = "deadbeef1234";
	const raw = `truncated\n[full output: rtk recall ${hash}]\n`;
	const handle = makeHandle({ stdout: raw, exitCode: 1 });
	let rerunCalls = 0;
	const original = makeHandle({ stdout: "complete original output\n", exitCode: 0 });
	const wrapped = wrapGuardedHandle(handle, {
		...baseOptions,
		isGrep: true,
		recoverImpl: async () => ({ text: [], errors: ["missing"] }),
		rerunOriginal: async () => {
			rerunCalls += 1;
			original.finish(0);
			return original;
		},
	});
	handle.finish();
	const first = await wrapped.result();
	const second = await wrapped.result();
	assert.equal(first.stdout.text, "complete original output\n");
	assert.equal(first.exitCode, 0);
	assert.equal(second, first);
	assert.equal(rerunCalls, 1);
});

await test("recall 失败: grep 回退抛错/基础设施失败时返回原 RTK 结果且 exitCode 不变", async () => {
	const hash = "deadbeef1234";
	const raw = `truncated\n[full output: rtk recall ${hash}]\n`;
	for (const rerunOriginal of [
		async () => {
			throw new Error("rerun spawn failed");
		},
		async () => {
			const rerun = makeHandle({ stdout: "x" });
			rerun.finish();
			rerun.result = () => Promise.reject(new Error("rerun result failed"));
			return rerun;
		},
	]) {
		const handle = makeHandle({ stdout: raw, exitCode: 4 });
		const wrapped = wrapGuardedHandle(handle, {
			...baseOptions,
			isGrep: true,
			recoverImpl: async () => ({ text: [], errors: ["missing"] }),
			rerunOriginal,
		});
		handle.finish();
		const result = await wrapped.result();
		assert.equal(result.stdout.text, raw);
		assert.equal(result.exitCode, 4);
	}
});

await test("recall 失败但没有 rerunOriginal 时保留原结果", async () => {
	const raw = "partial rtk recall deadbeef1234";
	const handle = makeHandle({ stdout: raw, exitCode: 5 });
	const wrapped = wrapGuardedHandle(handle, {
		...baseOptions,
		isGrep: true,
		recoverImpl: async () => ({ text: [], errors: ["missing"] }),
	});
	handle.finish();
	const result = await wrapped.result();
	assert.equal(result.stdout.text, raw);
	assert.equal(result.exitCode, 5);
});

await test("部分恢复（缺少某个 hash）视为失败，不交付不完整结果", async () => {
	const handle = makeHandle({
		stdout: "rtk recall aaaa1111\nrtk recall bbbb2222\n",
		exitCode: 1,
	});
	const wrapped = wrapGuardedHandle(handle, {
		...baseOptions,
		isGrep: false,
		recoverImpl: async () => ({
			text: [{ hash: "aaaa1111", text: "FULL-A\n" }],
			errors: [],
		}),
	});
	handle.finish();
	const result = await wrapped.result();
	assert.equal(result.stdout.text, "rtk recall aaaa1111\nrtk recall bbbb2222\n");
	assert.equal(result.exitCode, 1);
});

await test("后台 observed.stdout: 运行中为空，done 等恢复完成后按字节偏移交付全文", async () => {
	const hash = "7cd9d90721a9a449";
	const raw = `partial\n[full output: rtk recall ${hash}]\n`;
	const full = "中文行\nfull line two\n";
	const handle = makeHandle({ stdout: raw, stderr: "err while running\n" });
	const gate = deferred();
	const wrapped = wrapGuardedHandle(handle, {
		...baseOptions,
		isGrep: true,
		recoverImpl: async () => {
			await gate.promise;
			return { text: [{ hash, text: full }], errors: [] };
		},
	});
	// 运行中：受保护 grep 的 stdout 与 stderr 都暂不交付，偏移不前进。
	assert.deepEqual(wrapped.observed.stdout.readFrom(0), { text: "", nextOffset: 0, lossy: false });
	assert.deepEqual(wrapped.observed.stdout.readFrom(7), { text: "", nextOffset: 7, lossy: false });
	assert.deepEqual(wrapped.observed.stderr.readFrom(0), { text: "", nextOffset: 0, lossy: false });
	assert.equal(wrapped.status, "running");
	assert.equal(wrapped.exitCode, null);

	handle.finish(0);
	let doneSettled = false;
	wrapped.done.then(() => {
		doneSettled = true;
	});
	await tick();
	assert.equal(doneSettled, false, "recall 未完成前 done 不能结束（否则 job 最终排空会丢输出）");
	gate.resolve();
	await wrapped.done;
	assert.equal(doneSettled, true);

	const fullBytes = Buffer.byteLength(full, "utf8");
	const first = wrapped.observed.stdout.readFrom(0);
	assert.equal(first.text, full);
	assert.equal(first.nextOffset, fullBytes);
	assert.equal(first.lossy, false);
	assert.equal("spillPath" in first, false);
	const second = wrapped.observed.stdout.readFrom(first.nextOffset);
	assert.deepEqual(second, { text: "", nextOffset: fullBytes, lossy: false });
	// 从中间字节偏移读取，验证虚拟偏移不是字符串下标。
	const offset = Buffer.byteLength("中文行\n", "utf8");
	const middle = wrapped.observed.stdout.readFrom(offset);
	assert.equal(middle.text, "full line two\n");
	assert.equal(middle.nextOffset, fullBytes);
	assert.equal(wrapped.observed.stderr.readFrom(0).text, "err while running\n");
	assert.equal(wrapped.observed.stderr.readFrom(0).nextOffset, Buffer.byteLength("err while running\n"));
	assert.equal(wrapped.status, "completed");
	assert.equal(wrapped.exitCode, 0);
});

await test("后台 observed.stdout: 无 recall 提示时进程结束前仍为空，结束后透传原流", async () => {
	const handle = makeHandle({ stdout: "plain raw output\n", stderr: "err\n" });
	const wrapped = wrapGuardedHandle(handle, {
		...baseOptions,
		isGrep: false,
		recoverImpl: async () => {
			throw new Error("should not be called");
		},
	});
	assert.deepEqual(wrapped.observed.stdout.readFrom(0), { text: "", nextOffset: 0, lossy: false });
	handle.finish();
	await wrapped.done;
	assert.equal(wrapped.observed.stdout.readFrom(0).text, "plain raw output\n");
	assert.equal(wrapped.observed.stdout.readFrom(0).nextOffset, Buffer.byteLength("plain raw output\n"));
	assert.equal(wrapped.observed.stderr.readFrom(0).text, "err\n");
});

await test("后台 pump 模式循环读取只得到一次恢复全文，不重复输出", async () => {
	const hash = "7cd9d90721a9a449";
	const handle = makeHandle({ stdout: `partial rtk recall ${hash}` });
	const wrapped = wrapGuardedHandle(handle, {
		...baseOptions,
		isGrep: true,
		recoverImpl: async () => ({ text: [{ hash, text: "FULL OUTPUT\n" }], errors: [] }),
	});
	handle.finish();
	await wrapped.done;
	let cursor = 0;
	const chunks = [];
	for (let i = 0; i < 5; i += 1) {
		const read = wrapped.observed.stdout.readFrom(cursor);
		if (read.text !== "") chunks.push(read.text);
		cursor = read.nextOffset;
	}
	assert.deepEqual(chunks, ["FULL OUTPUT\n"]);
	assert.equal(cursor, Buffer.byteLength("FULL OUTPUT\n"));
});

await test("F2: recall 失败时 guard 回退 grep，observed stdout/stderr 与 result 一致且只重跑一次", async () => {
	const hash = "deadbeef1234";
	const raw = `truncated\n[full output: rtk recall ${hash}]\n`;
	const handle = makeHandle({ stdout: raw, stderr: "rtk stderr\n", exitCode: 1 });
	let rerunCalls = 0;
	const rerunStdout = "重跑 stdout\nsecond line\n";
	const rerunStderr = "重跑 stderr\n";
	const original = makeHandle({ stdout: rerunStdout, stderr: rerunStderr, exitCode: 2 });
	const wrapped = wrapGuardedHandle(handle, {
		...baseOptions,
		isGrep: true,
		recoverImpl: async () => ({ text: [], errors: ["missing"] }),
		rerunOriginal: async () => {
			rerunCalls += 1;
			original.finish(2);
			return original;
		},
	});
	// 运行中 stdout/stderr 都不交付，避免先把 RTK 截断内容或 stderr 送进 job ring。
	assert.deepEqual(wrapped.observed.stdout.readFrom(0), { text: "", nextOffset: 0, lossy: false });
	assert.deepEqual(wrapped.observed.stderr.readFrom(0), { text: "", nextOffset: 0, lossy: false });
	handle.finish(1);
	await wrapped.done;
	assert.equal(rerunCalls, 1);
	assert.equal(wrapped.status, "completed");
	assert.equal(wrapped.exitCode, 2, "最终退出码应与最终交付的 grep 重跑结果一致");
	assert.equal(wrapped.signal, null);

	const stdoutBytes = Buffer.byteLength(rerunStdout, "utf8");
	const out = wrapped.observed.stdout.readFrom(0);
	assert.equal(out.text, rerunStdout);
	assert.equal(out.nextOffset, stdoutBytes);
	assert.equal(out.lossy, false);
	assert.equal("spillPath" in out, false);
	assert.deepEqual(wrapped.observed.stdout.readFrom(out.nextOffset), { text: "", nextOffset: stdoutBytes, lossy: false });
	const prefixBytes = Buffer.byteLength("重跑 ", "utf8");
	const middle = wrapped.observed.stdout.readFrom(prefixBytes);
	assert.equal(middle.text, "stdout\nsecond line\n");
	assert.equal(middle.nextOffset, stdoutBytes);
	assert.equal(wrapped.observed.stdout.readFrom(0).text, rerunStdout, "重复读同一偏移不消耗、不重复追加");

	const stderrBytes = Buffer.byteLength(rerunStderr, "utf8");
	const err = wrapped.observed.stderr.readFrom(0);
	assert.equal(err.text, rerunStderr);
	assert.equal(err.nextOffset, stderrBytes);
	assert.equal(err.lossy, false);
	assert.deepEqual(wrapped.observed.stderr.readFrom(err.nextOffset), { text: "", nextOffset: stderrBytes, lossy: false });

	const result = await wrapped.result();
	const again = await wrapped.result();
	assert.equal(result, again);
	assert.equal(result.stdout.text, rerunStdout);
	assert.equal(result.stderr.text, rerunStderr);
	assert.equal(result.exitCode, 2);
	assert.equal(rerunCalls, 1);
	// result() 之后再读 observed：仍只交付同一份全文，没有第二次重跑/重复输出。
	assert.equal(wrapped.observed.stdout.readFrom(0).text, rerunStdout);
	assert.equal(wrapped.observed.stderr.readFrom(0).text, rerunStderr);
	assert.equal(rerunCalls, 1);
});

await test("F2: result() 先读后 observed 再读也只回退一次，stdout/stderr 一致", async () => {
	const hash = "deadbeef1234";
	const raw = `truncated\n[full output: rtk recall ${hash}]\n`;
	const handle = makeHandle({ stdout: raw, stderr: "rtk stderr\n", exitCode: 1 });
	let rerunCalls = 0;
	const rerunStdout = "RERUN OUT\n";
	const rerunStderr = "RERUN ERR\n";
	const original = makeHandle({ stdout: rerunStdout, stderr: rerunStderr, exitCode: 0 });
	const wrapped = wrapGuardedHandle(handle, {
		...baseOptions,
		isGrep: true,
		recoverImpl: async () => ({ text: [], errors: ["missing"] }),
		rerunOriginal: async () => {
			rerunCalls += 1;
			original.finish(0);
			return original;
		},
	});
	handle.finish(1);
	const result = await wrapped.result();
	assert.equal(rerunCalls, 1);
	assert.equal(result.stdout.text, rerunStdout);
	assert.equal(result.stderr.text, rerunStderr);
	assert.equal(result.exitCode, 0);
	await wrapped.done;
	assert.equal(wrapped.exitCode, 0);
	assert.equal(wrapped.observed.stdout.readFrom(0).text, rerunStdout);
	assert.equal(wrapped.observed.stderr.readFrom(0).text, rerunStderr);
	assert.equal(wrapped.observed.stdout.readFrom(0).nextOffset, Buffer.byteLength(rerunStdout));
	assert.equal(wrapped.observed.stderr.readFrom(0).nextOffset, Buffer.byteLength(rerunStderr));
	const again = await wrapped.result();
	assert.equal(again, result);
	assert.equal(rerunCalls, 1);
});

await test("F2: grep 回退也失败时 observed/result 保留原 RTK stdout/stderr/exitCode，只重跑一次", async () => {
	const hash = "deadbeef1234";
	const raw = `truncated\n[full output: rtk recall ${hash}]\n`;
	for (const mode of ["throw", "reject"]) {
		const handle = makeHandle({ stdout: raw, stderr: "rtk stderr\n", exitCode: 3 });
		let rerunCalls = 0;
		const rerunOriginal = async () => {
			rerunCalls += 1;
			if (mode === "throw") throw new Error("rerun spawn failed");
			const rerun = makeHandle({ stdout: "x" });
			rerun.finish(0);
			rerun.result = () => Promise.reject(new Error("rerun result failed"));
			return rerun;
		};
		const wrapped = wrapGuardedHandle(handle, {
			...baseOptions,
			isGrep: true,
			recoverImpl: async () => ({ text: [], errors: ["missing"] }),
			rerunOriginal,
		});
		handle.finish(3);
		await wrapped.done;
		assert.equal(rerunCalls, 1, mode);
		assert.equal(wrapped.status, "completed", mode);
		assert.equal(wrapped.exitCode, 3, mode);
		const out = wrapped.observed.stdout.readFrom(0);
		assert.equal(out.text, raw, mode);
		assert.equal(out.nextOffset, Buffer.byteLength(raw), mode);
		assert.equal(wrapped.observed.stdout.readFrom(out.nextOffset).text, "", mode);
		const err = wrapped.observed.stderr.readFrom(0);
		assert.equal(err.text, "rtk stderr\n", mode);
		assert.equal(err.nextOffset, Buffer.byteLength("rtk stderr\n"), mode);
		const result = await wrapped.result();
		assert.equal(result.stdout.text, raw, mode);
		assert.equal(result.stderr.text, "rtk stderr\n", mode);
		assert.equal(result.exitCode, 3, mode);
		assert.equal(rerunCalls, 1, mode);
		assert.equal(wrapped.observed.stdout.readFrom(0).text, raw, mode);
		assert.equal(wrapped.observed.stderr.readFrom(0).text, "rtk stderr\n", mode);
	}
});

await test("F2: done 与 observed 等待 grep 回退完成，回退期间不泄露 RTK 输出", async () => {
	const hash = "deadbeef1234";
	const raw = `truncated\n[full output: rtk recall ${hash}]\n`;
	const handle = makeHandle({ stdout: raw, stderr: "rtk stderr\n", exitCode: 1 });
	let rerunCalls = 0;
	const original = makeHandle({ stdout: "RERUN OUT\n", stderr: "RERUN ERR\n", exitCode: 0 });
	const wrapped = wrapGuardedHandle(handle, {
		...baseOptions,
		isGrep: true,
		recoverImpl: async () => ({ text: [], errors: ["missing"] }),
		rerunOriginal: async () => {
			rerunCalls += 1;
			return original;
		},
	});
	handle.finish(1);
	let doneSettled = false;
	wrapped.done.then(() => {
		doneSettled = true;
	});
	for (let i = 0; i < 20 && rerunCalls === 0; i += 1) await tick();
	assert.equal(rerunCalls, 1);
	await tick();
	assert.equal(doneSettled, false, "grep 回退未完成前 done 不能结束");
	assert.deepEqual(wrapped.observed.stdout.readFrom(0), { text: "", nextOffset: 0, lossy: false });
	assert.deepEqual(wrapped.observed.stderr.readFrom(0), { text: "", nextOffset: 0, lossy: false });
	original.finish(0);
	await wrapped.done;
	assert.equal(doneSettled, true);
	assert.equal(wrapped.observed.stdout.readFrom(0).text, "RERUN OUT\n");
	assert.equal(wrapped.observed.stderr.readFrom(0).text, "RERUN ERR\n");
	assert.equal(wrapped.exitCode, 0);
	assert.equal(rerunCalls, 1);
});

await test("Proxy 透传 status/exitCode/signal/kill/readOutput 与其他方法", async () => {
	const handle = makeHandle({ stdout: "ok\n", stderr: "", exitCode: 6 });
	const wrapped = wrapGuardedHandle(handle, {
		...baseOptions,
		isGrep: false,
		recoverImpl: async () => ({ text: [], errors: [] }),
	});
	assert.equal(wrapped.status, "running");
	assert.equal(wrapped.kill(), true);
	assert.equal(handle.status, "killed");
	await wrapped.done;
	assert.equal(wrapped.status, "killed");
	assert.equal(wrapped.exitCode, null);
	assert.equal(wrapped.signal, null);
	assert.equal(wrapped.readOutput().delta, "ok\n");
	assert.equal(handle.readOutputCalls, 1);
	assert.equal(typeof wrapped.result, "function");
	assert.equal(typeof wrapped.observed.stdout.readFrom, "function");
});

await test("result() 基础设施失败保持拒绝，done 不拒绝、observed 不崩", async () => {
	const handle = makeHandle({ stdout: "" });
	handle.result = () => Promise.reject(new Error("spawn failed"));
	const events = [];
	const wrapped = wrapGuardedHandle(handle, {
		...baseOptions,
		isGrep: false,
		recoverImpl: async () => ({ text: [], errors: [] }),
		onResult: (event) => events.push(event),
	});
	handle.finish();
	await wrapped.done;
	await assert.rejects(wrapped.result(), /spawn failed/);
	assert.deepEqual(wrapped.observed.stdout.readFrom(0), { text: "", nextOffset: 0, lossy: false });
	assert.equal(wrapped.status, "completed");
	assert.equal(events[0].recovered, false);
	assert.equal(events[0].reason, "result-error");
});

await test("onResult 抛错不影响结果或 done；recoverImpl 抛错按恢复失败处理", async () => {
	const hash = "aaaa1111";
	const raw = "partial rtk recall aaaa1111";
	const handle = makeHandle({ stdout: raw, exitCode: 1 });
	const events = [];
	const wrapped = wrapGuardedHandle(handle, {
		...baseOptions,
		isGrep: false,
		recoverImpl: async () => {
			throw new Error("recall crashed");
		},
		onResult: (event) => {
			events.push(event);
			throw new Error("logger failed");
		},
	});
	handle.finish();
	await wrapped.done;
	const result = await wrapped.result();
	assert.equal(result.stdout.text, raw);
	assert.equal(result.exitCode, 1);
	assert.deepEqual(events.map((event) => event.reason), ["recall-failed"]);
});

await test("guard 的 injectGrepSafeFlags 导出可用（与 policy 同源）", () => {
	assert.equal(typeof injectGrepSafeFlags, "function");
	const injected = injectGrepSafeFlags("rtk grep -n INFO file");
	assert.equal(injected.injected, true);
	assert.equal(injected.command, "rtk grep --max-len 100000 --max 100000 -n INFO file");
});

console.log(failed === 0 ? "\nall guard cases passed" : `\n${failed} guard case(s) failed`);
process.exit(failed === 0 ? 0 : 1);
