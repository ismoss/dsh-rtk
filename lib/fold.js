/**
 * Structure-aware folding for full grep output.
 *
 * Pure string-to-string transform: parse `line:body` or `path:line:body`
 * prefixes, group lines by path + token count + normalized token template,
 * and replace profitable groups with a compact template plus first/last raw
 * anchors. Lines that cannot be parsed (or cannot be folded profitably) are
 * preserved in their original positions.
 */

const RAW_LINE_RE = /^(\d+):(.*)$/;
const RECALL_LINE_RE = /^(.+?):(\d+):(.*)$/;
const ISO_PREFIX_RE =
	/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})(?:[ \t]+|$)/;
const INTEGER_RE = /^-?\d+$/;

function utf8Bytes(text) {
	return Buffer.byteLength(text, "utf8");
}

function normalizeToken(token) {
	return token
		.replace(/https?:\/\/\S+/g, "{url}")
		.replace(/\b[0-9a-fA-F]{8,}\b/g, "{hex}")
		.replace(/\d+(?:\.\d+)?/g, "{n}");
}

function parseGrepLine(raw) {
	let path = null;
	let lineNo;
	let body;

	const rawMatch = RAW_LINE_RE.exec(raw);
	if (rawMatch) {
		lineNo = rawMatch[1];
		body = rawMatch[2];
	} else {
		const recallMatch = RECALL_LINE_RE.exec(raw);
		if (!recallMatch) return null;
		path = recallMatch[1];
		lineNo = recallMatch[2];
		body = recallMatch[3];
	}

	const timestampMatch = ISO_PREFIX_RE.exec(body);
	const withoutTimestamp = timestampMatch ? body.slice(timestampMatch[0].length) : body;
	const tokens = withoutTimestamp
		.split(/\s+/)
		.filter((token) => token.length > 0);
	const template = tokens.map(normalizeToken).join(" ");

	return { path, lineNo, tokens, template };
}

function commonPrefix(values) {
	let prefix = values[0];
	for (let i = 1; i < values.length && prefix.length > 0; i += 1) {
		const value = values[i];
		const limit = Math.min(prefix.length, value.length);
		let length = 0;
		while (length < limit && prefix[length] === value[length]) length += 1;
		prefix = prefix.slice(0, length);
	}
	return prefix;
}

function commonSuffix(values) {
	let suffix = values[0];
	for (let i = 1; i < values.length && suffix.length > 0; i += 1) {
		const value = values[i];
		const limit = Math.min(suffix.length, value.length);
		let length = 0;
		while (
			length < limit &&
			suffix[suffix.length - 1 - length] === value[value.length - 1 - length]
		) {
			length += 1;
		}
		suffix = suffix.slice(suffix.length - length);
	}
	return suffix;
}

function formatValues(values) {
	const distinct = [...new Set(values)];

	if (distinct.every((value) => INTEGER_RE.test(value))) {
		const numbers = [...new Set(distinct.map((value) => BigInt(value)))].sort((a, b) =>
			a < b ? -1 : a > b ? 1 : 0,
		);
		let step = null;
		if (numbers.length >= 2) {
			const delta = numbers[1] - numbers[0];
			if (
				delta > 0n &&
				numbers.every(
					(value, index) => index === 0 || value - numbers[index - 1] === delta,
				)
			) {
				step = delta;
			}
		}

		const first = numbers[0].toString();
		const last = numbers[numbers.length - 1].toString();
		if (step !== null) {
			return step === 1n ? `${first}..${last}` : `${first}..${last} step ${step.toString()}`;
		}
		if (numbers.length <= 24) return numbers.map((value) => value.toString()).join(",");
		return `${first}..${last} (${numbers.length} vals)`;
	}

	if (distinct.length <= 12) return distinct.join(",");
	return `<${distinct.length} distinct>`;
}

function renderTemplate(items) {
	const tokenCount = items[0].tokens.length;
	const parts = [];

	for (let index = 0; index < tokenCount; index += 1) {
		const values = items.map((item) => item.tokens[index]);
		const distinct = [...new Set(values)];
		if (distinct.length === 1) {
			parts.push(values[0]);
			continue;
		}

		const prefix = commonPrefix(distinct);
		const tails = distinct.map((value) => value.slice(prefix.length));
		const suffix = commonSuffix(tails);
		const middles = tails.map((tail) =>
			suffix.length > 0 ? tail.slice(0, tail.length - suffix.length) : tail,
		);
		parts.push(`${prefix}{${formatValues(middles)}}${suffix}`);
	}

	return parts.join(" ");
}

export function foldGrepOutput(text, options = {}) {
	if (typeof text !== "string" || text.length === 0) return null;

	const requestedMinGroup =
		options && typeof options === "object" ? options.minGroup : undefined;
	let minGroup = 4;
	if (requestedMinGroup !== undefined && requestedMinGroup !== null) {
		const numeric = Number(requestedMinGroup);
		if (Number.isFinite(numeric) && numeric >= 1) {
			minGroup = Math.floor(numeric);
		}
	}

	const hasTrailingNewline = text.endsWith("\n") || text.endsWith("\r");
	const normalized = text.replace(/\r\n|\r/g, "\n");
	const lines = normalized.split("\n");
	if (hasTrailingNewline) lines.pop();

	const entries = [];
	const groups = new Map();

	for (const raw of lines) {
		const parsed = parseGrepLine(raw);
		if (!parsed || parsed.tokens.length === 0) {
			entries.push({ kind: "raw", raw });
			continue;
		}

		const key = JSON.stringify([parsed.path, parsed.tokens.length, parsed.template]);
		const entry = {
			kind: "line",
			raw,
			path: parsed.path,
			lineNo: parsed.lineNo,
			tokens: parsed.tokens,
			key,
		};
		entries.push(entry);

		let group = groups.get(key);
		if (!group) {
			group = {
				key,
				path: parsed.path,
				template: parsed.template,
				items: [],
			};
			groups.set(key, group);
		}
		group.items.push(entry);
	}

	const plans = new Map();
	for (const [key, group] of groups) {
		if (group.items.length < minGroup) continue;

		const first = group.items[0];
		const last = group.items[group.items.length - 1];
		const range =
			group.path === null
				? `L${first.lineNo}-${last.lineNo}`
				: `L${first.lineNo}-L${last.lineNo}`;
		const pathPart = group.path === null ? "" : `${group.path} `;
		const header = `[fold x${group.items.length} ${pathPart}${range}] ${renderTemplate(
			group.items,
		)}`;
		const blockLines = [header, `| first ${first.raw}`, `| last ${last.raw}`];
		const originalBlock = group.items.map((item) => item.raw).join("\n");
		const foldedBlock = blockLines.join("\n");

		if (utf8Bytes(foldedBlock) >= utf8Bytes(originalBlock)) continue;
		plans.set(key, blockLines);
	}

	if (plans.size === 0) return null;

	const outputLines = [];
	const emitted = new Set();
	for (const entry of entries) {
		if (entry.kind !== "line") {
			outputLines.push(entry.raw);
			continue;
		}

		const plan = plans.get(entry.key);
		if (!plan) {
			outputLines.push(entry.raw);
			continue;
		}
		if (emitted.has(entry.key)) continue;

		emitted.add(entry.key);
		outputLines.push(...plan);
	}

	const result =
		outputLines.join("\n") + (hasTrailingNewline ? "\n" : "");
	if (result.length === 0) return null;
	if (utf8Bytes(result) >= utf8Bytes(text)) return null;
	return result;
}

export default { foldGrepOutput };
