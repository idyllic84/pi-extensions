/**
 * Loopback HTTP message broker and peer-to-peer coordination state machine.
 *
 * Neither peer is assigned a fixed role. The broker only delivers peer-to-peer
 * messages, queues human questions/interjections, tracks mutual `signal_done`
 * consensus, enforces an optional soft message budget, and nudges if both peers
 * become idle without calling a coordination tool.
 */

import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { DualEventDetails, PeerId, TargetPeer } from "./protocol.ts";

export interface PeerDeliveryAdapter {
	sendToPeer(peerId: PeerId, prompt: string, streamingBehavior: "followUp" | "steer"): boolean;
	isPeerIdle(peerId: PeerId): boolean;
	isPeerAlive(peerId: PeerId): boolean;
}

export interface BrokerHooks {
	onEvent(details: DualEventDetails, content: string): void;
	onStateChange(): void;
	onComplete(result: BrokerCompletion): void;
}

export interface BrokerCompletion {
	reason: "consensus" | "stopped" | "error";
	summaryA?: string;
	summaryB?: string;
	messagesExchanged: number;
	errorMessage?: string;
}

export interface PendingUserQuestion {
	fromPeer: PeerId;
	fromLabel: string;
	question: string;
	resolve: (answer: string) => void;
}

export interface BrokerSnapshot {
	messagesExchanged: number;
	maxMessages: number;
	pausedAtLimit: boolean;
	doneA: boolean;
	doneB: boolean;
	pendingQuestion: { fromLabel: string; question: string } | null;
	finished: boolean;
}

interface QueuedPeerMessage {
	from: PeerId;
	to: PeerId;
	message: string;
	urgent: boolean;
}

export class DualAgentBroker {
	readonly token: string;
	readonly labelA: string;
	readonly labelB: string;
	private readonly adapter: PeerDeliveryAdapter;
	private readonly hooks: BrokerHooks;
	private readonly idleWatchdogMs: number;
	private server: Server | null = null;
	private baseUrl = "";

	private maxMessages: number;
	private messagesExchanged = 0;
	private pausedAtLimit = false;
	private heldMessage: QueuedPeerMessage | null = null;

	private doneSummary: Record<PeerId, string | undefined> = { a: undefined, b: undefined };
	private lastActivePeer: PeerId = "a";
	private lastSettledText: Record<PeerId, string> = { a: "", b: "" };
	private idleNudges = 0;
	private idleTimer: ReturnType<typeof setTimeout> | undefined;

	private pendingQuestion: PendingUserQuestion | null = null;
	private questionQueue: Array<() => void> = [];
	private finished = false;

	constructor(options: {
		labelA: string;
		labelB: string;
		maxMessages: number;
		adapter: PeerDeliveryAdapter;
		hooks: BrokerHooks;
		idleWatchdogMs?: number;
	}) {
		this.token = randomBytes(24).toString("hex");
		this.labelA = options.labelA;
		this.labelB = options.labelB;
		this.maxMessages = Math.max(1, options.maxMessages);
		this.adapter = options.adapter;
		this.hooks = options.hooks;
		this.idleWatchdogMs = options.idleWatchdogMs ?? 3500;
	}

	async start(): Promise<string> {
		this.server = createServer((req, res) => {
			void this.handleHttpRequest(req, res);
		});
		await new Promise<void>((resolve, reject) => {
			this.server!.once("error", reject);
			this.server!.listen(0, "127.0.0.1", () => resolve());
		});
		const addr = this.server.address() as AddressInfo;
		this.baseUrl = `http://127.0.0.1:${addr.port}`;
		return this.baseUrl;
	}

	getBaseUrl(): string {
		return this.baseUrl;
	}

	getSnapshot(): BrokerSnapshot {
		return {
			messagesExchanged: this.messagesExchanged,
			maxMessages: this.maxMessages,
			pausedAtLimit: this.pausedAtLimit,
			doneA: this.doneSummary.a !== undefined,
			doneB: this.doneSummary.b !== undefined,
			pendingQuestion: this.pendingQuestion
				? { fromLabel: this.pendingQuestion.fromLabel, question: this.pendingQuestion.question }
				: null,
			finished: this.finished,
		};
	}

	peerLabel(peerId: PeerId): string {
		return peerId === "a" ? `Peer A (${this.labelA})` : `Peer B (${this.labelB})`;
	}

	otherPeer(peerId: PeerId): PeerId {
		return peerId === "a" ? "b" : "a";
	}

	/** Called when a peer finishes an RPC turn (`agent_settled`). */
	notifyPeerSettled(peerId: PeerId, lastAssistantText: string): void {
		if (this.finished) return;
		this.lastActivePeer = peerId;
		this.lastSettledText[peerId] = lastAssistantText;
		this.scheduleIdleCheck();
	}

	/** Called when a peer process unexpectedly dies. */
	notifyPeerExited(peerId: PeerId, detail: string): void {
		if (this.finished) return;
		this.clearIdleTimer();
		const msg = `${this.peerLabel(peerId)} exited unexpectedly (${detail}).`;
		this.hooks.onEvent({ kind: "system", from: "System", to: "Session" }, msg);
		this.finish({
			reason: "error",
			summaryA: this.doneSummary.a,
			summaryB: this.doneSummary.b,
			messagesExchanged: this.messagesExchanged,
			errorMessage: msg,
		});
	}

	/**
	 * Handle a direct peer-to-peer message (`send_to_peer`).
	 * Exposed as a method so unit tests can drive the broker directly as well as via HTTP.
	 */
	handlePeerMessage(from: PeerId, message: string, urgent = false): { delivered: boolean; note: string } {
		if (this.finished) {
			return { delivered: false, note: "Collaboration session has already ended." };
		}
		const trimmed = message.trim();
		if (!trimmed) {
			return { delivered: false, note: "Message cannot be empty." };
		}

		this.clearIdleTimer();
		this.idleNudges = 0;
		this.lastActivePeer = from;

		// Any new peer-to-peer message reopens mutual consensus.
		const hadDone = this.doneSummary.a !== undefined || this.doneSummary.b !== undefined;
		this.doneSummary.a = undefined;
		this.doneSummary.b = undefined;

		const to = this.otherPeer(from);

		if (this.messagesExchanged >= this.maxMessages) {
			this.pausedAtLimit = true;
			this.heldMessage = { from, to, message: trimmed, urgent };
			this.hooks.onEvent(
				{ kind: "system", from: "System", to: "User" },
				`Soft limit reached (${this.messagesExchanged}/${this.maxMessages} peer messages). ` +
					`Type /dual-more [N] to continue, type any message to guide both peers, or /dual-stop to finish.`,
			);
			this.hooks.onStateChange();
			return {
				delivered: false,
				note: `Soft message budget (${this.maxMessages}) reached. Waiting for the user to grant more messages or stop.`,
			};
		}

		this.deliverPeerMessage({ from, to, message: trimmed, urgent }, hadDone);
		return { delivered: true, note: `Delivered to ${this.peerLabel(to)} (message #${this.messagesExchanged}).` };
	}

	/** Handle `signal_done({ summary })` from one peer. */
	handleSignalDone(from: PeerId, summary: string): { finalized: boolean; note: string } {
		if (this.finished) {
			return { finalized: true, note: "Collaboration session has already ended." };
		}
		const trimmed = summary.trim() || "(no summary provided)";
		this.clearIdleTimer();
		this.idleNudges = 0;
		this.doneSummary[from] = trimmed;

		const to = this.otherPeer(from);
		this.hooks.onEvent(
			{ kind: "done_proposed", from: this.peerLabel(from), to: this.peerLabel(to) },
			trimmed,
		);
		this.hooks.onStateChange();

		if (this.doneSummary.a !== undefined && this.doneSummary.b !== undefined) {
			this.finish({
				reason: "consensus",
				summaryA: this.doneSummary.a,
				summaryB: this.doneSummary.b,
				messagesExchanged: this.messagesExchanged,
			});
			return { finalized: true, note: "Both peers agreed the task is complete. Closing session." };
		}

		this.adapter.sendToPeer(
			to,
			`[From ${this.peerLabel(from)} — Proposed Completion]\n` +
				`${trimmed}\n\n` +
				`If you agree the request is complete and verified, call \`signal_done({ summary })\` to finish. ` +
				`Otherwise, call \`send_to_peer\` with any remaining concerns or follow-up work.`,
			"followUp",
		);
		return {
			finalized: false,
			note: `Recorded your completion vote. Waiting for ${this.peerLabel(to)} to confirm with signal_done or continue discussion.`,
		};
	}

	/** Handle `ask_user({ question })` from one peer; resolves once the user replies. */
	async handleAskUser(from: PeerId, question: string): Promise<string> {
		if (this.finished) return "Collaboration session has already ended.";
		const trimmed = question.trim();
		if (!trimmed) return "Question cannot be empty.";

		// Serialize concurrent questions so only one user prompt is active at a time.
		if (this.pendingQuestion) {
			await new Promise<void>((resolve) => {
				this.questionQueue.push(resolve);
			});
			if (this.finished) return "Collaboration session has already ended.";
		}

		this.clearIdleTimer();
		const fromLabel = this.peerLabel(from);
		this.hooks.onEvent({ kind: "ask_user", from: fromLabel, to: "You" }, trimmed);

		const answer = await new Promise<string>((resolve) => {
			this.pendingQuestion = { fromPeer: from, fromLabel, question: trimmed, resolve };
			this.hooks.onStateChange();
		});

		const to = this.otherPeer(from);
		this.adapter.sendToPeer(
			to,
			`[User answered ${fromLabel}'s question]\nQuestion: ${trimmed}\nAnswer: ${answer}`,
			"followUp",
		);
		return answer;
	}

	/**
	 * Inject a human interjection or answer.
	 * If a peer is currently awaiting `ask_user` and target is `"both"`, this fulfills the question.
	 */
	injectUserMessage(text: string, target: TargetPeer = "both"): { kind: "answered" | "broadcast"; note: string } {
		const trimmed = text.trim();
		if (!trimmed || this.finished) {
			return { kind: "broadcast", note: "Nothing sent." };
		}

		if (this.pendingQuestion && target === "both") {
			const pending = this.pendingQuestion;
			this.pendingQuestion = null;
			this.hooks.onEvent({ kind: "user_answer", from: "You", to: pending.fromLabel }, trimmed);
			pending.resolve(trimmed);
			const nextWaiter = this.questionQueue.shift();
			if (nextWaiter) nextWaiter();
			this.hooks.onStateChange();
			return { kind: "answered", note: `Answered ${pending.fromLabel} and synced to both peers.` };
		}

		this.clearIdleTimer();
		this.idleNudges = 0;
		// User interjection reopens consensus so peers address the new guidance.
		this.doneSummary.a = undefined;
		this.doneSummary.b = undefined;

		if (this.pausedAtLimit) {
			this.maxMessages += 10;
			this.pausedAtLimit = false;
			if (this.heldMessage) {
				const held = this.heldMessage;
				this.heldMessage = null;
				this.deliverPeerMessage(held, false);
			}
		}

		const targetLabel = target === "both" ? "Both Peers" : this.peerLabel(target);
		this.hooks.onEvent({ kind: "user_message", from: "You", to: targetLabel }, trimmed);

		const prompt =
			target === "both"
				? `[User interjection to both peers]:\n${trimmed}\n\nAcknowledge and coordinate with your peer via \`send_to_peer\` if your plan changes.`
				: `[User interjection directly to you]:\n${trimmed}\n\nCoordinate with your peer via \`send_to_peer\` if this changes your shared plan.`;

		if (target === "both" || target === "a") {
			this.adapter.sendToPeer("a", prompt, "steer");
		}
		if (target === "both" || target === "b") {
			this.adapter.sendToPeer("b", prompt, "steer");
		}

		this.hooks.onStateChange();
		return { kind: "broadcast", note: `Sent to ${targetLabel}.` };
	}

	/** Raise the soft message budget and flush any held message. */
	grantMoreMessages(extra = 20): number {
		const increment = Math.max(1, Math.floor(extra));
		this.maxMessages += increment;
		this.pausedAtLimit = false;
		if (this.heldMessage) {
			const held = this.heldMessage;
			this.heldMessage = null;
			this.deliverPeerMessage(held, false);
		}
		this.hooks.onStateChange();
		return this.maxMessages;
	}

	/** User-requested graceful stop. */
	stopByUser(): void {
		if (this.finished) return;
		this.finish({
			reason: "stopped",
			summaryA: this.doneSummary.a,
			summaryB: this.doneSummary.b,
			messagesExchanged: this.messagesExchanged,
		});
	}

	async close(): Promise<void> {
		this.clearIdleTimer();
		if (this.pendingQuestion) {
			const pending = this.pendingQuestion;
			this.pendingQuestion = null;
			pending.resolve("Session stopped by user.");
		}
		while (this.questionQueue.length > 0) {
			this.questionQueue.shift()?.();
		}
		const server = this.server;
		this.server = null;
		if (!server) return;
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}

	private deliverPeerMessage(msg: QueuedPeerMessage, reopenedConsensus: boolean): void {
		this.messagesExchanged++;
		const fromLabel = this.peerLabel(msg.from);
		const toLabel = this.peerLabel(msg.to);
		this.hooks.onEvent(
			{
				kind: "peer_message",
				from: fromLabel,
				to: toLabel,
				urgent: msg.urgent,
				messageNumber: this.messagesExchanged,
			},
			msg.message,
		);

		const prefix = reopenedConsensus
			? `[From ${fromLabel} — Consensus reopened]`
			: msg.urgent
				? `[URGENT From ${fromLabel}]`
				: `[From ${fromLabel}]`;

		this.adapter.sendToPeer(msg.to, `${prefix}\n${msg.message}`, msg.urgent ? "steer" : "followUp");
		this.hooks.onStateChange();
	}

	private scheduleIdleCheck(): void {
		this.clearIdleTimer();
		if (this.finished || this.pausedAtLimit || this.pendingQuestion) return;
		if (!this.adapter.isPeerIdle("a") || !this.adapter.isPeerIdle("b")) return;

		this.idleTimer = setTimeout(() => {
			this.idleTimer = undefined;
			if (this.finished || this.pausedAtLimit || this.pendingQuestion) return;
			if (!this.adapter.isPeerIdle("a") || !this.adapter.isPeerIdle("b")) return;
			if (this.doneSummary.a !== undefined && this.doneSummary.b !== undefined) return;

			if (this.idleNudges >= 2) {
				this.hooks.onEvent(
					{ kind: "system", from: "System", to: "User" },
					"Both peers are idle without finalizing. Type a message to nudge them, or run /dual-stop to end.",
				);
				this.hooks.onStateChange();
				return;
			}

			this.idleNudges++;
			// Nudge the peer that has not yet called signal_done (preferring the last active peer).
			const target: PeerId =
				this.doneSummary[this.lastActivePeer] === undefined
					? this.lastActivePeer
					: this.otherPeer(this.lastActivePeer);
			const snippet = this.lastSettledText[target].slice(0, 200);
			const hint = snippet
				? `Your last assistant output ("${snippet}${this.lastSettledText[target].length > 200 ? "..." : ""}") is private and was NOT sent to your peer.`
				: "Both you and your peer are currently idle without completing the session.";

			this.adapter.sendToPeer(
				target,
				`[System reminder]: ${hint} Use \`send_to_peer\` to message your peer, \`ask_user\` if you need human input, or \`signal_done\` if you believe the task is complete.`,
				"followUp",
			);
		}, this.idleWatchdogMs);
	}

	private clearIdleTimer(): void {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = undefined;
		}
	}

	private finish(result: BrokerCompletion): void {
		if (this.finished) return;
		this.finished = true;
		this.clearIdleTimer();
		if (this.pendingQuestion) {
			const pending = this.pendingQuestion;
			this.pendingQuestion = null;
			pending.resolve("Collaboration finished.");
		}
		this.hooks.onStateChange();
		this.hooks.onComplete(result);
	}

	private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
		if (req.headers.authorization !== `Bearer ${this.token}`) {
			this.sendJson(res, 401, { error: "Unauthorized" });
			return;
		}
		if (req.method !== "POST") {
			this.sendJson(res, 405, { error: "Method not allowed" });
			return;
		}

		let body: Record<string, unknown>;
		try {
			body = (await readJsonBody(req)) as Record<string, unknown>;
		} catch {
			this.sendJson(res, 400, { error: "Invalid JSON body" });
			return;
		}

		const from = body.peerId;
		if (from !== "a" && from !== "b") {
			this.sendJson(res, 400, { error: "Invalid peerId" });
			return;
		}

		if (req.url === "/send") {
			const result = this.handlePeerMessage(
				from,
				typeof body.message === "string" ? body.message : "",
				body.urgent === true,
			);
			this.sendJson(res, 200, result);
			return;
		}

		if (req.url === "/signal-done") {
			const result = this.handleSignalDone(from, typeof body.summary === "string" ? body.summary : "");
			this.sendJson(res, 200, result);
			return;
		}

		if (req.url === "/ask-user") {
			const answer = await this.handleAskUser(from, typeof body.question === "string" ? body.question : "");
			this.sendJson(res, 200, { answer });
			return;
		}

		this.sendJson(res, 404, { error: "Unknown route" });
	}

	private sendJson(res: ServerResponse, status: number, payload: unknown): void {
		const data = JSON.stringify(payload);
		res.writeHead(status, {
			"content-type": "application/json",
			"content-length": Buffer.byteLength(data),
		});
		res.end(data);
	}
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) {
		chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
	}
	return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
