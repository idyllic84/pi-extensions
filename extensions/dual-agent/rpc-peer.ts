/**
 * Windowless JSONL RPC subprocess wrapper for a long-lived Pi peer process.
 *
 * Uses strict LF framing (never `readline`, which splits on U+2028/U+2029) and
 * tracks live state (`idle`, `thinking`, `tool:<name>`) plus per-turn usage.
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Usage } from "@earendil-works/pi-ai";
import type { ModelSpec, PeerId } from "./protocol.ts";

export type PeerRuntimeStatus = "starting" | "idle" | "thinking" | "exited" | "error" | `tool:${string}`;

export interface PeerUsageEvent {
	peerId: PeerId;
	provider: string;
	model: string;
	usage: Usage;
}

export interface RpcPeerCallbacks {
	onStatusChange?: (peerId: PeerId, status: PeerRuntimeStatus) => void;
	onUsage?: (event: PeerUsageEvent) => void;
	onSettled?: (peerId: PeerId, lastAssistantText: string) => void;
	onExit?: (peerId: PeerId, code: number | null, signal: NodeJS.Signals | null, stderr: string) => void;
	onProtocolError?: (peerId: PeerId, message: string) => void;
}

export interface RpcPeerOptions {
	peerId: PeerId;
	modelSpec: ModelSpec;
	cwd: string;
	env: Record<string, string>;
	callbacks: RpcPeerCallbacks;
}

/** Resolve the exact Pi executable/script currently running this host session. */
export function resolvePiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtualScript =
		currentScript !== undefined &&
		(currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}

	const execName = path.basename(process.execPath).toLowerCase();
	if (!/^(node|bun)(\.exe)?$/.test(execName)) {
		return { command: process.execPath, args };
	}

	return { command: "pi", args };
}

function extractAssistantText(message: unknown): string {
	if (!message || typeof message !== "object") return "";
	const record = message as { role?: unknown; content?: unknown };
	if (record.role !== "assistant" || !Array.isArray(record.content)) return "";
	const parts: string[] = [];
	for (const block of record.content) {
		if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
			const text = (block as { text?: unknown }).text;
			if (typeof text === "string" && text.trim()) parts.push(text.trim());
		}
	}
	return parts.join("\n");
}

function isUsageObject(value: unknown): value is Usage {
	if (!value || typeof value !== "object") return false;
	const rec = value as Record<string, unknown>;
	return typeof rec.input === "number" && typeof rec.output === "number" && typeof rec.totalTokens === "number";
}

export class RpcPeerProcess {
	readonly peerId: PeerId;
	readonly modelSpec: ModelSpec;
	private readonly cwd: string;
	private readonly env: Record<string, string>;
	private readonly callbacks: RpcPeerCallbacks;
	private proc: ChildProcessWithoutNullStreams | null = null;
	private status: PeerRuntimeStatus = "starting";
	private stdoutBuffer = "";
	private stderrText = "";
	private requestCounter = 0;
	private lastAssistantText = "";
	private stopping = false;
	private killTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(options: RpcPeerOptions) {
		this.peerId = options.peerId;
		this.modelSpec = options.modelSpec;
		this.cwd = options.cwd;
		this.env = options.env;
		this.callbacks = options.callbacks;
	}

	getStatus(): PeerRuntimeStatus {
		return this.status;
	}

	isAlive(): boolean {
		return this.proc !== null && this.proc.exitCode === null && this.proc.signalCode === null;
	}

	start(): void {
		const args = ["--mode", "rpc", "--no-session"];
		if (this.modelSpec.provider) {
			args.push("--provider", this.modelSpec.provider);
		}
		args.push("--model", this.modelSpec.model);
		if (this.modelSpec.thinking) {
			args.push("--thinking", this.modelSpec.thinking);
		}

		const invocation = resolvePiInvocation(args);
		const proc = spawn(invocation.command, invocation.args, {
			cwd: this.cwd,
			env: { ...process.env, ...this.env },
			shell: false,
			windowsHide: true,
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.proc = proc;
		this.setStatus("idle");

		proc.stdout.setEncoding("utf8");
		proc.stdout.on("data", (chunk: string) => {
			this.stdoutBuffer += chunk;
			while (true) {
				const newlineIdx = this.stdoutBuffer.indexOf("\n");
				if (newlineIdx === -1) break;
				let line = this.stdoutBuffer.slice(0, newlineIdx);
				this.stdoutBuffer = this.stdoutBuffer.slice(newlineIdx + 1);
				if (line.endsWith("\r")) line = line.slice(0, -1);
				if (line.trim().length > 0) this.handleLine(line);
			}
		});

		proc.stderr.setEncoding("utf8");
		proc.stderr.on("data", (chunk: string) => {
			this.stderrText = (this.stderrText + chunk).slice(-8000);
		});

		proc.on("error", (err) => {
			this.setStatus("error");
			this.callbacks.onProtocolError?.(this.peerId, `Spawn error: ${err.message}`);
		});

		proc.on("exit", (code, signal) => {
			if (this.killTimer) {
				clearTimeout(this.killTimer);
				this.killTimer = undefined;
			}
			this.setStatus("exited");
			this.callbacks.onExit?.(this.peerId, code, signal, this.stderrText);
		});
	}

	/**
	 * Send a prompt to the peer. Always includes `streamingBehavior` so messages
	 * are accepted immediately when idle and safely queued when the peer is busy.
	 */
	sendPrompt(message: string, streamingBehavior: "followUp" | "steer" = "followUp"): boolean {
		return this.writeCommand({
			id: `dual-${this.peerId}-${++this.requestCounter}`,
			type: "prompt",
			message,
			streamingBehavior,
		});
	}

	/** Request an orderly shutdown (stdin EOF, then SIGTERM, then SIGKILL fallback). */
	async stop(): Promise<void> {
		const proc = this.proc;
		if (!proc || this.stopping) return;
		this.stopping = true;

		if (proc.exitCode !== null || proc.signalCode !== null) return;

		await new Promise<void>((resolve) => {
			const done = () => {
				if (this.killTimer) {
					clearTimeout(this.killTimer);
					this.killTimer = undefined;
				}
				resolve();
			};

			proc.once("exit", done);
			try {
				this.writeCommand({ id: `dual-${this.peerId}-abort`, type: "abort" });
				proc.stdin.end();
			} catch {}

			this.killTimer = setTimeout(() => {
				if (proc.exitCode === null && proc.signalCode === null) {
					try {
						proc.kill("SIGTERM");
					} catch {}
				}
				this.killTimer = setTimeout(() => {
					if (proc.exitCode === null && proc.signalCode === null) {
						try {
							proc.kill("SIGKILL");
						} catch {}
					}
					done();
				}, 2500);
			}, 2500);
		});
	}

	private writeCommand(record: Record<string, unknown>): boolean {
		if (!this.proc || !this.isAlive() || this.stopping) return false;
		try {
			this.proc.stdin.write(`${JSON.stringify(record)}\n`);
			return true;
		} catch {
			return false;
		}
	}

	private setStatus(next: PeerRuntimeStatus): void {
		if (this.status === next) return;
		this.status = next;
		this.callbacks.onStatusChange?.(this.peerId, next);
	}

	private handleLine(line: string): void {
		let record: Record<string, unknown>;
		try {
			record = JSON.parse(line) as Record<string, unknown>;
		} catch {
			return;
		}

		const type = record.type;
		if (type === "response") {
			if (record.success === false && typeof record.error === "string") {
				this.callbacks.onProtocolError?.(this.peerId, `RPC ${String(record.command ?? "")} failed: ${record.error}`);
			}
			return;
		}

		if (type === "agent_start" || type === "turn_start" || type === "message_start") {
			this.setStatus("thinking");
			return;
		}

		if (type === "tool_execution_start") {
			const toolName = typeof record.toolName === "string" ? record.toolName : "tool";
			this.setStatus(`tool:${toolName}`);
			return;
		}

		if (type === "tool_execution_end") {
			this.setStatus("thinking");
			return;
		}

		if (type === "message_end") {
			const msg = record.message as Record<string, unknown> | undefined;
			if (msg && msg.role === "assistant") {
				const text = extractAssistantText(msg);
				if (text) this.lastAssistantText = text;
				if (isUsageObject(msg.usage)) {
					this.callbacks.onUsage?.({
						peerId: this.peerId,
						provider: typeof msg.provider === "string" ? msg.provider : (this.modelSpec.provider ?? "unknown"),
						model: typeof msg.model === "string" ? msg.model : this.modelSpec.model,
						usage: msg.usage,
					});
				}
				if (msg.stopReason === "error" && typeof msg.errorMessage === "string") {
					this.callbacks.onProtocolError?.(this.peerId, `Model error: ${msg.errorMessage}`);
				}
			}
			return;
		}

		if (type === "agent_settled") {
			this.setStatus("idle");
			const text = this.lastAssistantText;
			this.lastAssistantText = "";
			this.callbacks.onSettled?.(this.peerId, text);
			return;
		}

		// Respond to non-blocking extension UI requests if a subagent extension ever triggers one.
		if (type === "extension_ui_request" && typeof record.id === "string") {
			const method = record.method;
			if (method === "confirm") {
				this.writeCommand({ type: "extension_ui_response", id: record.id, confirmed: false });
			} else if (method === "select" || method === "input" || method === "editor") {
				this.writeCommand({ type: "extension_ui_response", id: record.id, cancelled: true });
			}
		}
	}
}
