import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Shared protocol types, CLI parsing, and peer collaboration prompts
 * for the dual-agent peer-to-peer extension.
 */

export const PROMPTS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "prompts");

export const ENV_ROLE = "PI_DUAL_ROLE";
export const ENV_PEER_ID = "PI_DUAL_PEER_ID";
export const ENV_PEER_NAME = "PI_DUAL_PEER_NAME";
export const ENV_OTHER_NAME = "PI_DUAL_OTHER_NAME";
export const ENV_BROKER_URL = "PI_DUAL_BROKER_URL";
export const ENV_BROKER_TOKEN = "PI_DUAL_BROKER_TOKEN";
export const ENV_TASK = "PI_DUAL_TASK";

export const CUSTOM_TYPE_EVENT = "dual-agent-event";
export const CUSTOM_TYPE_SUMMARY = "dual-agent-summary";

export type PeerId = "a" | "b";
export type TargetPeer = "both" | "a" | "b";

export interface ModelSpec {
	/** Display label as provided or resolved. */
	label: string;
	provider?: string;
	model: string;
	thinking?: string;
}

export interface ParsedDualArgs {
	modelA?: string;
	modelB?: string;
	maxMessages: number;
	saveLog: boolean;
	logPath?: string;
	task: string;
}

export interface DualAgentSettings {
	modelA?: string;
	modelB?: string;
	maxMessages?: number;
	saveLog?: boolean;
}

export interface DualEventDetails {
	kind: "peer_message" | "user_message" | "ask_user" | "user_answer" | "done_proposed" | "system";
	from: string;
	to: string;
	urgent?: boolean;
	messageNumber?: number;
}

export interface DualSummaryDetails {
	modelA: string;
	modelB: string;
	messagesExchanged: number;
	reason: "consensus" | "stopped" | "error";
	summaryA?: string;
	summaryB?: string;
	logPath?: string;
}

const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh"]);

/**
 * Parse a model specification such as:
 * - `anthropic/claude-opus-5.5`
 * - `openai/gpt-6.2-sol:high`
 * - `claude-opus-5.5`
 */
export function parseModelSpec(raw: string): ModelSpec {
	const trimmed = raw.trim();
	let rest = trimmed;
	let thinking: string | undefined;

	const colonIdx = rest.lastIndexOf(":");
	if (colonIdx > 0) {
		const suffix = rest.slice(colonIdx + 1).toLowerCase();
		if (THINKING_LEVELS.has(suffix)) {
			thinking = suffix;
			rest = rest.slice(0, colonIdx);
		}
	}

	const slashIdx = rest.indexOf("/");
	if (slashIdx > 0) {
		return {
			label: trimmed,
			provider: rest.slice(0, slashIdx),
			model: rest.slice(slashIdx + 1),
			thinking,
		};
	}

	return {
		label: trimmed,
		model: rest,
		thinking,
	};
}

/**
 * Tokenize `/dual` arguments, supporting flags anywhere before the task:
 *   /dual <modelA> <modelB> [--max-messages N] [--save [path]] [--no-save] <task...>
 *   /dual --a <modelA> --b <modelB> <task...>
 *   /dual <task...>   (when default models are configured in settings.json)
 */
export function parseDualArgs(rawArgs: string, defaults?: DualAgentSettings): ParsedDualArgs {
	const tokens = tokenizeShellLike(rawArgs);
	let modelA: string | undefined;
	let modelB: string | undefined;
	let maxMessages = defaults?.maxMessages ?? 30;
	let saveLog = defaults?.saveLog ?? true;
	let logPath: string | undefined;
	const rest: string[] = [];

	let i = 0;
	while (i < tokens.length) {
		const tok = tokens[i];
		if ((tok === "--a" || tok === "-a") && i + 1 < tokens.length) {
			modelA = tokens[i + 1];
			i += 2;
			continue;
		}
		if ((tok === "--b" || tok === "-b") && i + 1 < tokens.length) {
			modelB = tokens[i + 1];
			i += 2;
			continue;
		}
		if ((tok === "--max-messages" || tok === "-m") && i + 1 < tokens.length) {
			const parsed = Number.parseInt(tokens[i + 1], 10);
			if (Number.isFinite(parsed) && parsed > 0) maxMessages = parsed;
			i += 2;
			continue;
		}
		if (tok === "--no-save") {
			saveLog = false;
			i += 1;
			continue;
		}
		if (tok === "--save") {
			saveLog = true;
			const next = tokens[i + 1];
			if (next && !next.startsWith("-") && (next.endsWith(".md") || next.includes("/") || next.includes("\\"))) {
				logPath = next;
				i += 2;
				continue;
			}
			i += 1;
			continue;
		}
		if (tok === "--") {
			rest.push(...tokens.slice(i + 1));
			break;
		}
		rest.push(tok);
		i += 1;
	}

	// Positional `<modelA> <modelB> <task...>` when both leading tokens look like model specs
	// (either explicitly `provider/model` or no defaults are set and at least 3 tokens exist).
	if (!modelA && !modelB && rest.length >= 2) {
		const firstLooksLikeModel = rest[0].includes("/");
		const secondLooksLikeModel = rest[1].includes("/");
		if (firstLooksLikeModel && secondLooksLikeModel) {
			modelA = rest.shift();
			modelB = rest.shift();
		} else if (!defaults?.modelA && !defaults?.modelB && rest.length >= 3) {
			modelA = rest.shift();
			modelB = rest.shift();
		}
	}

	return {
		modelA: modelA ?? defaults?.modelA,
		modelB: modelB ?? defaults?.modelB,
		maxMessages,
		saveLog,
		logPath,
		task: rest.join(" ").trim(),
	};
}

/** Parse optional `@a` / `@b` prefix from user interjection text. */
export function parseInterjectionTarget(raw: string): { target: TargetPeer; text: string } {
	const trimmed = raw.trim();
	const match = trimmed.match(/^@(a|b|peer-a|peer-b|all|both)\b[:\s-]*(.*)$/i);
	if (!match) {
		return { target: "both", text: trimmed };
	}
	const prefix = match[1].toLowerCase();
	const body = match[2].trim();
	if (prefix === "a" || prefix === "peer-a") return { target: "a", text: body };
	if (prefix === "b" || prefix === "peer-b") return { target: "b", text: body };
	return { target: "both", text: body };
}

function tokenizeShellLike(input: string): string[] {
	const out: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < input.length; i++) {
		const ch = input[i];
		if (quote) {
			if (ch === quote) {
				quote = null;
			} else if (ch === "\\" && quote === '"' && i + 1 < input.length) {
				current += input[++i];
			} else {
				current += ch;
			}
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			continue;
		}
		if (/\s/.test(ch)) {
			if (current.length > 0) {
				out.push(current);
				current = "";
			}
			continue;
		}
		current += ch;
	}
	if (current.length > 0) out.push(current);
	return out;
}

const FALLBACK_SYSTEM_PROMPT = [
	"## Peer-to-Peer Dual-Agent Collaboration",
	"",
	"You are **{{selfTag}}** ({{selfLabel}}), collaborating as an **equal peer** with **{{otherTag}}** ({{otherLabel}}) to complete the user's request.",
	"There are NO predefined roles. Use `send_to_peer`, `ask_user`, and `signal_done` to negotiate the plan, division of labor, workspace ownership, user questions, and mutual completion.",
	"",
	"### User Request",
	"{{task}}",
].join("\n");

const FALLBACK_OPENING =
	"User request:\n{{task}}\n\nYou are {{selfTag}} ({{selfLabel}}), collaborating with {{otherTag}} ({{otherLabel}}) as equal peers. Inspect relevant context and use `send_to_peer` to negotiate your plan, division of labor, workspace ownership, user questions, and completion criteria before modifying files.";

export function renderPromptTemplate(template: string, vars: Record<string, string>): string {
	return template.replace(/\{\{(\w+)\}\}/g, (match, key: string) => (key in vars ? vars[key] : match));
}

function loadPromptTemplate(fileName: string, fallback: string, promptsDir = PROMPTS_DIR): string {
	const filePath = path.join(promptsDir, fileName);
	try {
		const raw = fs.readFileSync(filePath, "utf8").trim();
		if (raw.length > 0) return raw;
	} catch {}
	return fallback;
}

/** Build the equal-peer collaboration prompt injected into both subagents (loaded from prompts/system.md). */
export function buildPeerSystemPrompt(
	options: {
		peerId: PeerId;
		selfLabel: string;
		otherLabel: string;
		task: string;
	},
	promptsDir = PROMPTS_DIR,
): string {
	const selfTag = options.peerId === "a" ? "Peer A" : "Peer B";
	const otherTag = options.peerId === "a" ? "Peer B" : "Peer A";
	const template = loadPromptTemplate("system.md", FALLBACK_SYSTEM_PROMPT, promptsDir);
	return renderPromptTemplate(template, {
		selfTag,
		otherTag,
		selfLabel: options.selfLabel,
		otherLabel: options.otherLabel,
		task: options.task,
	});
}

/** Build the initial opening prompt for each peer (loaded from prompts/opening.md). */
export function buildInitialPeerPrompt(
	options: {
		peerId: PeerId;
		selfLabel: string;
		otherLabel: string;
		task: string;
	},
	promptsDir = PROMPTS_DIR,
): string {
	const selfTag = options.peerId === "a" ? "Peer A" : "Peer B";
	const otherTag = options.peerId === "a" ? "Peer B" : "Peer A";
	const template = loadPromptTemplate("opening.md", FALLBACK_OPENING, promptsDir);
	return renderPromptTemplate(template, {
		selfTag,
		otherTag,
		selfLabel: options.selfLabel,
		otherLabel: options.otherLabel,
		task: options.task,
	});
}
