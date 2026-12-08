/**
 * Strict, zero-dependency parser for the restricted declarative YAML subset used by
 * architecture/constraints.yaml (mappings, block/flow sequences, scalars, comments).
 * Rejects anchors, aliases, merge keys, and custom tags so repository YAML remains pure data.
 */

interface SourceLine {
	lineNo: number;
	indent: number;
	content: string;
}

function stripComment(line: string): string {
	let inSingle = false;
	let inDouble = false;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (ch === "'" && !inDouble) {
			inSingle = !inSingle;
		} else if (ch === '"' && !inSingle && line[i - 1] !== "\\") {
			inDouble = !inDouble;
		} else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
			return line.slice(0, i).trimEnd();
		}
	}
	return line.trimEnd();
}

function splitFlowItems(inner: string): string[] {
	const items: string[] = [];
	let current = "";
	let inSingle = false;
	let inDouble = false;
	let depth = 0;
	for (let i = 0; i < inner.length; i++) {
		const ch = inner[i];
		if (ch === "'" && !inDouble) {
			inSingle = !inSingle;
			current += ch;
		} else if (ch === '"' && !inSingle && inner[i - 1] !== "\\") {
			inDouble = !inDouble;
			current += ch;
		} else if (!inSingle && !inDouble && (ch === "[" || ch === "{")) {
			depth += 1;
			current += ch;
		} else if (!inSingle && !inDouble && (ch === "]" || ch === "}")) {
			depth -= 1;
			current += ch;
		} else if (!inSingle && !inDouble && depth === 0 && ch === ",") {
			items.push(current.trim());
			current = "";
		} else {
			current += ch;
		}
	}
	if (current.trim().length > 0) {
		items.push(current.trim());
	}
	return items;
}

function parseScalar(raw: string, lineNo: number): unknown {
	const text = raw.trim();
	if (text === "") return "";
	if (text.startsWith("!") || text.startsWith("&") || text.startsWith("*")) {
		throw new Error(`Line ${lineNo}: YAML tags, anchors, and aliases are forbidden in constraints.yaml.`);
	}
	if (text === "[]") return [];
	if (text === "{}") return {};
	if (text.startsWith("[") && text.endsWith("]")) {
		const inner = text.slice(1, -1).trim();
		if (!inner) return [];
		return splitFlowItems(inner).map((item) => parseScalar(item, lineNo));
	}
	if (text.startsWith("{") && text.endsWith("}")) {
		const inner = text.slice(1, -1).trim();
		const obj: Record<string, unknown> = {};
		if (!inner) return obj;
		for (const part of splitFlowItems(inner)) {
			const idx = findKeyColon(part);
			if (idx === -1) throw new Error(`Line ${lineNo}: invalid flow mapping entry "${part}".`);
			const key = part.slice(0, idx).trim();
			const val = part.slice(idx + 1).trim();
			obj[unquoteKey(key)] = parseScalar(val, lineNo);
		}
		return obj;
	}
	if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
		if (text.startsWith('"')) {
			return JSON.parse(text) as string;
		}
		return text.slice(1, -1).replace(/''/g, "'");
	}
	if (text === "true") return true;
	if (text === "false") return false;
	if (text === "null" || text === "~") return null;
	if (/^-?\d+$/.test(text)) return Number.parseInt(text, 10);
	if (/^-?\d+\.\d+$/.test(text)) return Number.parseFloat(text);
	return text;
}

function unquoteKey(key: string): string {
	if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
		return key.slice(1, -1);
	}
	return key;
}

function findKeyColon(content: string): number {
	let inSingle = false;
	let inDouble = false;
	for (let i = 0; i < content.length; i++) {
		const ch = content[i];
		if (ch === "'" && !inDouble) {
			inSingle = !inSingle;
		} else if (ch === '"' && !inSingle && content[i - 1] !== "\\") {
			inDouble = !inDouble;
		} else if (!inSingle && !inDouble && ch === ":" && (i + 1 === content.length || content[i + 1] === " ")) {
			return i;
		}
	}
	return -1;
}

export function parseRestrictedYaml(source: string): unknown {
	const rawLines = source.replace(/\r\n/g, "\n").split("\n");
	const lines: SourceLine[] = [];
	for (let i = 0; i < rawLines.length; i++) {
		const raw = rawLines[i];
		if (raw.includes("\t")) {
			throw new Error(`Line ${i + 1}: tabs are not allowed in YAML indentation.`);
		}
		const stripped = stripComment(raw);
		if (!stripped.trim()) continue;
		const indent = stripped.length - stripped.trimStart().length;
		const content = stripped.trimStart();
		if (content === "---" || content === "...") continue;
		lines.push({ lineNo: i + 1, indent, content });
	}
	if (lines.length === 0) return {};

	let pos = 0;

	function parseBlock(minIndent: number): unknown {
		const line = lines[pos];
		if (!line) return {};
		if (line.content === "-" || line.content.startsWith("- ")) {
			return parseSequence(line.indent);
		}
		return parseMapping(minIndent);
	}

	function parseSequence(seqIndent: number): unknown[] {
		const arr: unknown[] = [];
		while (pos < lines.length) {
			const line = lines[pos];
			if (line.indent < seqIndent) break;
			if (line.indent > seqIndent) {
				throw new Error(`Line ${line.lineNo}: unexpected indentation in sequence.`);
			}
			if (line.content !== "-" && !line.content.startsWith("- ")) break;

			const rest = line.content.slice(1).trim();
			pos += 1;
			if (rest === "") {
				if (pos < lines.length && lines[pos].indent > seqIndent) {
					arr.push(parseBlock(lines[pos].indent));
				} else {
					arr.push(null);
				}
				continue;
			}

			const colonIdx = findKeyColon(rest);
			if (colonIdx !== -1 && !rest.startsWith('"') && !rest.startsWith("'") && !rest.startsWith("{")) {
				// Inline mapping item starting on the `- key: value` line.
				const itemIndent = seqIndent + 2;
				const key = unquoteKey(rest.slice(0, colonIdx).trim());
				const valStr = rest.slice(colonIdx + 1).trim();
				const obj: Record<string, unknown> = {};
				if (valStr !== "") {
					obj[key] = parseScalar(valStr, line.lineNo);
				} else if (pos < lines.length && lines[pos].indent > itemIndent) {
					obj[key] = parseBlock(lines[pos].indent);
				} else {
					obj[key] = null;
				}
				while (pos < lines.length && lines[pos].indent >= itemIndent) {
					if (lines[pos].indent !== itemIndent) {
						throw new Error(`Line ${lines[pos].lineNo}: inconsistent indentation inside sequence item.`);
					}
					const next = lines[pos];
					const nextColon = findKeyColon(next.content);
					if (nextColon === -1) {
						throw new Error(`Line ${next.lineNo}: expected mapping entry inside sequence item.`);
					}
					const k = unquoteKey(next.content.slice(0, nextColon).trim());
					const v = next.content.slice(nextColon + 1).trim();
					pos += 1;
					if (v !== "") {
						obj[k] = parseScalar(v, next.lineNo);
					} else if (pos < lines.length && lines[pos].indent > itemIndent) {
						obj[k] = parseBlock(lines[pos].indent);
					} else {
						obj[k] = null;
					}
				}
				arr.push(obj);
			} else {
				arr.push(parseScalar(rest, line.lineNo));
			}
		}
		return arr;
	}

	function parseMapping(mapIndent: number): Record<string, unknown> {
		const obj: Record<string, unknown> = {};
		while (pos < lines.length) {
			const line = lines[pos];
			if (line.indent < mapIndent) break;
			if (line.indent > mapIndent) {
				throw new Error(`Line ${line.lineNo}: unexpected indentation in mapping.`);
			}
			const colonIdx = findKeyColon(line.content);
			if (colonIdx === -1) {
				throw new Error(`Line ${line.lineNo}: expected "key: value" mapping entry.`);
			}
			const key = unquoteKey(line.content.slice(0, colonIdx).trim());
			const valStr = line.content.slice(colonIdx + 1).trim();
			pos += 1;
			if (valStr !== "") {
				obj[key] = parseScalar(valStr, line.lineNo);
			} else if (pos < lines.length && lines[pos].indent > mapIndent) {
				obj[key] = parseBlock(lines[pos].indent);
			} else {
				obj[key] = null;
			}
		}
		return obj;
	}

	return parseBlock(lines[0].indent);
}
