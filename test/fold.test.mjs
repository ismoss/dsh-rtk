/**
 * Fold 模块测试（纯字符串，不调用 rtk）。
 * 跑法：node test/fold.test.mjs
 */
import assert from "node:assert/strict";
import { foldGrepOutput } from "../lib/fold.js";
import foldDefault from "../lib/fold.js";

const TS = "2026-03-14T08:00:00.000Z";
const HEARTBEAT_BASE = Date.parse("2026-03-14T08:00:45.760Z");

function isoAt(offsetMs) {
	return new Date(HEARTBEAT_BASE + offsetMs).toISOString();
}

function tsAtSecond(offsetSeconds) {
	const date = new Date(Date.parse(TS) + offsetSeconds * 1000);
	return date.toISOString();
}

function heartbeatLines(count) {
	return Array.from({ length: count }, (_, index) =>
		`${index + 1}:${tsAtSecond(index)} INFO [ci] heartbeat elapsedSec=${2 + index * 2} stage=test activeJobs=1 queueDepth=0`,
	);
}

function realisticSample() {
	const before = [
		`logs/build.log:140:${TS} INFO [ci] build started buildId=BUILD-2026-0314-R2 runId=RUN-7F3A9C2D`,
		`logs/build.log:141:${tsAtSecond(40)} INFO [test] summary passed=9 failed=4 total=13 exitCode=1 failedIds=TC-RETRY-013,TC-RETRY-014`,
	];
	const heartbeat = Array.from({ length:25 }, (_, index) => {
		const lineNo = 144 + index;
		const timestamp = isoAt(index * 1000);
		const elapsedSec = 2 + index * 2;
		return `logs/build.log:${lineNo}:${timestamp} INFO  [ci] heartbeat elapsedSec=${elapsedSec} stage=test activeJobs=1 queueDepth=0`;
	});
	const after = [
		`logs/build.log:169:${tsAtSecond(25)} INFO [test] step=test status=completed durationMs=18420`,
		`logs/build.log:170:${tsAtSecond(25)} INFO [publish] package=ledger-sync version=2.4.0-rc.3 files=48`,
	];
	return {
		before,
		heartbeat,
		after,
		input: [...before, ...heartbeat, ...after].join("\n") + "\n",
		header:
			"[fold x25 logs/build.log L144-L168] INFO [ci] heartbeat elapsedSec={2..50 step 2} stage=test activeJobs=1 queueDepth=0",
	};
}

let failed = 0;
function test(name, fn) {
	try {
		fn();
		console.log(`PASS  ${name}`);
	} catch (error) {
		failed += 1;
		console.log(`FAIL  ${name}`);
		console.log(String(error?.stack ?? error).split("\n").slice(0, 12).join("\n"));
	}
}

test("默认导出包含 foldGrepOutput", () => {
	assert.equal(typeof foldGrepOutput, "function");
	assert.equal(foldDefault.foldGrepOutput, foldGrepOutput);
});

test("recall 带路径格式：heartbeat 折叠、区间与常量、锚点、唯一行保留", () => {
	const { before, heartbeat, after, input, header } = realisticSample();
	const folded = foldGrepOutput(input);
	assert.ok(folded);

	const expected = [
		before[0],
		before[1],
		header,
		`| first ${heartbeat[0]}`,
		`| last ${heartbeat[heartbeat.length - 1]}`,
		after[0],
		after[1],
	].join("\n") + "\n";
	assert.equal(folded, expected);

	assert.ok(folded.includes("[fold x25 logs/build.log L144-L168]"));
	assert.ok(folded.includes("elapsedSec={2..50 step 2}"));
	assert.ok(folded.includes("stage=test activeJobs=1 queueDepth=0"));
	assert.ok(folded.includes("buildId=BUILD-2026-0314-R2"));
	assert.ok(folded.includes("runId=RUN-7F3A9C2D"));
	assert.ok(folded.includes(`| first ${heartbeat[0]}`));
	assert.ok(folded.includes(`| last ${heartbeat[heartbeat.length - 1]}`));
	assert.ok(folded.includes("2026-03-14T08:00:45.760Z"));
	assert.ok(folded.includes("2026-03-14T08:01:09.760Z"));
	assert.ok(!folded.includes("elapsedSec=26"));
	assert.equal((folded.match(/heartbeat/g) ?? []).length, 3);
});

test("原始 N:body 格式与 ISO 时间戳分离", () => {
	const lines = Array.from({ length: 4 }, (_, index) =>
		`${10 + index}:${tsAtSecond(index)} INFO stage=test attempt=${index + 1} job=ledger-sync-rollout mode=deterministic worker=ci-runner-07`,
	);
	const input = lines.join("\n") + "\n";
	const header =
		"[fold x4 L10-13] INFO stage=test attempt={1..4} job=ledger-sync-rollout mode=deterministic worker=ci-runner-07";
	const folded = foldGrepOutput(input);
	assert.ok(folded);
	assert.equal(
		folded,
		[header, `| first ${lines[0]}`, `| last ${lines[3]}`].join("\n") + "\n",
	);
	assert.ok(!header.includes("2026-03-14T"));
});

test("CRLF 输入按行拆分且输出统一使用 LF", () => {
	const lines = Array.from({ length: 4 }, (_, index) =>
		`${10 + index}:${tsAtSecond(index)} INFO stage=test attempt=${index + 1} job=ledger-sync-rollout mode=deterministic worker=ci-runner-07`,
	);
	const lfInput = lines.join("\n") + "\n";
	const crlfInput = lines.join("\r\n") + "\r\n";
	const foldedLf = foldGrepOutput(lfInput);
	const foldedCrlf = foldGrepOutput(crlfInput);
	assert.ok(foldedLf);
	assert.ok(foldedCrlf);
	assert.ok(!foldedCrlf.includes("\r"));
	assert.equal(foldedCrlf, foldedLf);
});

test("minGroup 边界：3 行不折、4 行折，显式 minGroup 生效", () => {
	const three = heartbeatLines(3).join("\n") + "\n";
	assert.equal(foldGrepOutput(three), null);

	const four = heartbeatLines(4).join("\n") + "\n";
	const folded = foldGrepOutput(four);
	assert.ok(folded);
	assert.equal(
		folded.split("\n")[0],
		"[fold x4 L1-4] INFO [ci] heartbeat elapsedSec={2..8 step 2} stage=test activeJobs=1 queueDepth=0",
	);
	assert.equal(foldGrepOutput(four, { minGroup: 5 }), null);
});

test("多个不同 path 不合并，header 与锚点保留 path", () => {
	const pathA = "logs/a.log";
	const pathB = "services/payments/logs/b.log";
	const linesA = Array.from({ length: 4 }, (_, index) =>
		`${pathA}:${index + 1}:${tsAtSecond(index)} INFO [ci] heartbeat elapsedSec=${2 + index * 2} stage=test activeJobs=1`,
	);
	const linesB = Array.from({ length: 4 }, (_, index) =>
		`${pathB}:${10 + index}:${tsAtSecond(index)} INFO [ci] heartbeat elapsedSec=${2 + index * 2} stage=test activeJobs=1`,
	);
	const input = [...linesA, ...linesB].join("\n") + "\n";
	const headerA =
		"[fold x4 logs/a.log L1-L4] INFO [ci] heartbeat elapsedSec={2..8 step 2} stage=test activeJobs=1";
	const headerB =
		"[fold x4 services/payments/logs/b.log L10-L13] INFO [ci] heartbeat elapsedSec={2..8 step 2} stage=test activeJobs=1";
	const folded = foldGrepOutput(input);
	assert.ok(folded);
	assert.equal(
		folded,
		[
			headerA,
			`| first ${linesA[0]}`,
			`| last ${linesA[3]}`,
			headerB,
			`| first ${linesB[0]}`,
			`| last ${linesB[3]}`,
		].join("\n") + "\n",
	);
	assert.deepEqual(
		folded.split("\n").filter((line) => line.startsWith("[fold ")),
		[headerA, headerB],
	);
	assert.ok(!folded.includes("[fold x8"));
});

test("同 path 但 token 数不同不合并", () => {
	const shortGroup = Array.from({ length: 4 }, (_, index) =>
		`logs/a.log:${index + 1}:${tsAtSecond(index)} INFO [ci] heartbeat elapsedSec=${2 + index * 2} stage=test activeJobs=1`,
	);
	const longGroup = Array.from({ length: 4 }, (_, index) =>
		`logs/a.log:${index + 5}:${tsAtSecond(index)} INFO [ci] heartbeat elapsedSec=${2 + index * 2} stage=test activeJobs=1 queueDepth=0`,
	);
	const folded = foldGrepOutput([...shortGroup, ...longGroup].join("\n") + "\n");
	assert.ok(folded);
	assert.equal(
		folded,
		[
			"[fold x4 logs/a.log L1-L4] INFO [ci] heartbeat elapsedSec={2..8 step 2} stage=test activeJobs=1",
			`| first ${shortGroup[0]}`,
			`| last ${shortGroup[3]}`,
			"[fold x4 logs/a.log L5-L8] INFO [ci] heartbeat elapsedSec={2..8 step 2} stage=test activeJobs=1 queueDepth=0",
			`| first ${longGroup[0]}`,
			`| last ${longGroup[3]}`,
		].join("\n") + "\n",
	);
});

test("URL / 8+ 位 hex / 数字归一化参与分组，非整数小集合用逗号列表", () => {
	const letters = ["a", "b", "c", "d", "e", "f", "g", "h"];
	const hexes = [
		"aaaaaaaa",
		"bbbbbbbb",
		"cccccccc",
		"dddddddd",
		"eeeeeeee",
		"ffffffff",
		"12345678",
		"87654321",
	];
	const retries = ["1.1", "2.22", "3.333", "4.4444", "5.5", "6.66", "7.777", "8.8888"];
	const lines = letters.map(
		(letter, index) =>
			`${index + 1}:${tsAtSecond(index)} INFO fetch url=https://svc-${letter}.example.com id=${hexes[index]} retry=${retries[index]} status=ok`,
	);
	const header =
		"[fold x8 L1-8] INFO fetch url=https://svc-{a,b,c,d,e,f,g,h}.example.com " +
		"id={aaaaaaaa,bbbbbbbb,cccccccc,dddddddd,eeeeeeee,ffffffff,12345678,87654321} " +
		"retry={1.1,2.22,3.333,4.4444,5.5,6.66,7.777,8.8888} status=ok";
	const folded = foldGrepOutput(lines.join("\n") + "\n");
	assert.ok(folded);
	assert.equal(
		folded,
		[header, `| first ${lines[0]}`, `| last ${lines[7]}`].join("\n") + "\n",
	);
});

test("高基数非整数 token 输出 <N distinct>", () => {
	const ratios = [
		"0.1",
		"1.2",
		"2.3",
		"3.4",
		"4.5",
		"5.6",
		"6.7",
		"7.8",
		"8.9",
		"9.1",
		"10.2",
		"11.3",
		"12.13",
	];
	const lines = ratios.map(
		(ratio, index) =>
			`${index + 1}:${TS} INFO service=ledger-reconciliation-worker status=ok ratio=${ratio}`,
	);
	const folded = foldGrepOutput(lines.join("\n") + "\n");
	assert.ok(folded);
	assert.equal(
		folded.split("\n")[0],
		"[fold x13 L1-13] INFO service=ledger-reconciliation-worker status=ok ratio={<13 distinct>}",
	);
	assert.ok(folded.includes(`| first ${lines[0]}`));
	assert.ok(folded.includes(`| last ${lines[12]}`));
	assert.ok(!folded.includes("ratio=6.7"));
	assert.equal((folded.match(/ratio=/g) ?? []).length, 3);
});

test("非等差整数：小集合用升序列表，大集合用区间 (N vals)", () => {
	const smallValues = ["1", "2", "4", "8"];
	const smallLines = smallValues.map(
		(value, index) =>
			`${index + 1}:${TS} INFO service=ledger-reconciliation-worker status=ok n=${value}`,
	);
	const smallFolded = foldGrepOutput(smallLines.join("\n") + "\n");
	assert.ok(smallFolded);
	assert.equal(
		smallFolded.split("\n")[0],
		"[fold x4 L1-4] INFO service=ledger-reconciliation-worker status=ok n={1,2,4,8}",
	);

	const largeValues = Array.from({ length: 24 }, (_, index) => String(index + 1));
	largeValues.push("100");
	const largeLines = largeValues.map(
		(value, index) =>
			`${index + 1}:${TS} INFO service=ledger-reconciliation-worker status=ok n=${value}`,
	);
	const largeFolded = foldGrepOutput(largeLines.join("\n") + "\n");
	assert.ok(largeFolded);
	assert.equal(
		largeFolded.split("\n")[0],
		"[fold x25 L1-25] INFO service=ledger-reconciliation-worker status=ok n={1..100 (25 vals)}",
	);
});

test("输出顺序：折叠块在首次出现位置，后面的 singleton 仍在块后", () => {
	const head = "1:unique head marker";
	const h1 = `2:${TS} INFO heartbeat elapsedSec=2 marker=constant stage=test`;
	const singleton = `3:${TS} INFO unique-singleton event=deploy`;
	const h2 = `4:${TS} INFO heartbeat elapsedSec=4 marker=constant stage=test`;
	const h3 = `5:${TS} INFO heartbeat elapsedSec=6 marker=constant stage=test`;
	const h4 = `6:${TS} INFO heartbeat elapsedSec=8 marker=constant stage=test`;
	const tail = "7:unique tail marker";
	const input = [head, h1, singleton, h2, h3, h4, tail].join("\n") + "\n";
	const folded = foldGrepOutput(input);
	assert.ok(folded);
	assert.equal(
		folded,
		[
			head,
			"[fold x4 L2-6] INFO heartbeat elapsedSec={2..8 step 2} marker=constant stage=test",
			`| first ${h1}`,
			`| last ${h4}`,
			singleton,
			tail,
		].join("\n") + "\n",
	);
	assert.ok(folded.indexOf("[fold ") > folded.indexOf(head));
	assert.ok(folded.indexOf("[fold ") < folded.indexOf(singleton));
	assert.ok(folded.indexOf(singleton) < folded.indexOf(tail));
});

test("无效、空、无可解析行与无收益输入返回 null", () => {
	assert.equal(foldGrepOutput(""), null);
	assert.equal(foldGrepOutput("\n\n"), null);
	assert.equal(foldGrepOutput(null), null);
	assert.equal(foldGrepOutput(undefined), null);
	assert.equal(foldGrepOutput(123), null);
	assert.equal(foldGrepOutput("not a grep line\njust text\n"), null);
	assert.equal(foldGrepOutput("1:alpha\n2:beta\n3:gamma\n4:delta\n"), null);
	assert.equal(foldGrepOutput("1:a=1\n2:a=2\n3:a=3\n4:a=4\n"), null);
});

test("确定性：同输入重复调用结果一致", () => {
	const { input } = realisticSample();
	const first = foldGrepOutput(input);
	const second = foldGrepOutput(input);
	assert.ok(first);
	assert.equal(first, second);
});

if (failed > 0) {
	console.error(`${failed} fold case(s) failed`);
	process.exit(1);
}
console.log("all fold cases passed");
