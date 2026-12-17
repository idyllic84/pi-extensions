/**
 * Dual-Agent Peer-to-Peer Collaboration Extension for Pi.
 *
 * Host mode (default): provides `/dual` (plus `/dual-say`, `/dual-reply`,
 * `/dual-more`, `/dual-status`, `/dual-stop`) to spawn two equal long-lived
 * `pi --mode rpc` subagent processes that negotiate everything peer-to-peer
 * while letting the human watch live and interject at any time.
 *
 * Child mode (`PI_DUAL_ROLE=peer`): registers only the symmetric P2P tools
 * (`send_to_peer`, `ask_user`, `signal_done`) and collaboration instructions.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { type BrokerCompletion, DualAgentBroker } from "./broker.ts";
import { registerPeerExtension } from "./peer-extension.ts";
import {
	buildInitialPeerPrompt,
	CUSTOM_TYPE_EVENT,
	CUSTOM_TYPE_SUMMARY,
	type DualAgentSettings,
	type DualEventDetails,
	type DualSummaryDetails,
	ENV_BROKER_TOKEN,
	ENV_BROKER_URL,
	ENV_OTHER_NAME,
	ENV_PEER_ID,
	ENV_PEER_NAME,
	ENV_ROLE,
	ENV_TASK,
	type ModelSpec,
	parseDualArgs,
	parseInterjectionTarget,
	parseModelSpec,
	type PeerId,
} from "./protocol.ts";
import { type PeerRuntimeStatus, RpcPeerProcess } from "./rpc-peer.ts";

const WIDGET_KEY = "dual-agent";

interface ActiveDualRun {
	task: string;
	specA: ModelSpec;
	specB: ModelSpec;
	broker: DualAgentBroker;
	peerA: RpcPeerProcess;
	peerB: RpcPeerProcess;
	logPath?: string;
	startedAt: number;
	totalTokens: number;
	totalCost: number;
	uiCtx: ExtensionContext;
	closing: boolean;
}

function formatStatusBadge(status: PeerRuntimeStatus, done: boolean): string {
	if (done) return "done (voted)";
	if (status.startsWith("tool:")) return `running ${status.slice(5)}`;
	return status;
}

function formatElapsed(startedAt: number): string {
	const sec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
	const m = Math.floor(sec / 60);
	const s = sec % 60;
	return m > 0 ? `${m}m${s}s` : `${s}s`;
}

function resolveLogFilePath(cwd: string, requested?: string): string {
	if (requested) {
		return path.isAbsolute(requested) ? requested : path.resolve(cwd, requested);
	}
	const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
	return path.join(os.tmpdir(), "pi-dual-agent", `dual-${stamp}.md`);
}

function appendLog(logPath: string | undefined, markdown: string): void {
	if (!logPath) return;
	try {
		fs.mkdirSync(path.dirname(logPath), { recursive: true });
		fs.appendFileSync(logPath, `${markdown}\n\n`, "utf8");
	} catch {}
}

function renderDualEventMessage(
	details: DualEventDetails | undefined,
	content: string,
	theme: Theme,
): Box {
	const box = new Box(1, 0, (t) => theme.bg("customMessageBg", t));
	if (!details) {
		box.addChild(new Text(content, 0, 0));
		return box;
	}

	let header: string;
	if (details.kind === "ask_user") {
		header = theme.bold(theme.fg("warning", `? ${details.from} asks You (type directly to reply)`));
	} else if (details.kind === "user_answer") {
		header = theme.bold(theme.fg("success", `↳ You answered ${details.to} (synced to both)`));
	} else if (details.kind === "user_message") {
		header = theme.bold(theme.fg("accent", `» You → ${details.to}`));
	} else if (details.kind === "done_proposed") {
		header = theme.bold(theme.fg("success", `✓ ${details.from} signaled DONE`));
	} else if (details.kind === "system") {
		header = theme.fg("warning", `[Dual-Agent]`);
	} else {
		const seq = details.messageNumber ? `#${details.messageNumber} ` : "";
		const tag = details.urgent ? "[URGENT] " : "";
		const color = details.from.startsWith("Peer A") ? "accent" : "borderAccent";
		header = theme.bold(theme.fg(color, `${seq}${tag}${details.from} → ${details.to}`));
	}

	box.addChild(new Text(`${header}\n${theme.fg("customMessageText", content)}`, 0, 0));
	return box;
}

function renderDualSummaryMessage(
	details: DualSummaryDetails | undefined,
	content: string,
	theme: Theme,
): Box {
	const box = new Box(1, 1, (t) => theme.bg("customMessageBg", t));
	const title =
		details?.reason === "consensus"
			? theme.bold(theme.fg("success", `Dual-Agent Consensus (${details.modelA} ↔ ${details.modelB})`))
			: details?.reason === "stopped"
				? theme.bold(theme.fg("warning", `Dual-Agent Stopped (${details.modelA} ↔ ${details.modelB})`))
				: theme.bold(theme.fg("error", `Dual-Agent Ended with Error`));
	box.addChild(new Text(`${title}\n\n${content}`, 0, 0));
	return box;
}

export default function dualAgentExtension(pi: ExtensionAPI): void {
	if (process.env[ENV_ROLE] === "peer") {
		registerPeerExtension(pi);
		return;
	}

	let activeRun: ActiveDualRun | null = null;

	const updateWidget = (run: ActiveDualRun | null): void => {
		if (!run) return;
		if (!run.uiCtx.hasUI) return;
		const snap = run.broker.getSnapshot();
		const statusA = formatStatusBadge(run.peerA.getStatus(), snap.doneA);
		const statusB = formatStatusBadge(run.peerB.getStatus(), snap.doneB);

		const lines = [
			`[Dual-Agent P2P · ${snap.messagesExchanged}/${snap.maxMessages} msgs · ${formatElapsed(run.startedAt)} · ${run.totalTokens.toLocaleString()} tok]`,
			`  Peer A (${run.specA.label}): ${statusA}   |   Peer B (${run.specB.label}): ${statusB}`,
		];

		if (snap.pendingQuestion) {
			lines.push(
				`  WAITING FOR YOUR REPLY (${snap.pendingQuestion.fromLabel}): ${snap.pendingQuestion.question.slice(0, 120)}`,
			);
			lines.push(`  Type your answer and press Enter (or /dual-reply <answer>) · /dual-stop to cancel`);
		} else if (snap.pausedAtLimit) {
			lines.push(`  PAUSED AT SOFT LIMIT — /dual-more [N] to continue · type directly to guide · /dual-stop to end`);
		} else {
			lines.push(`  Interject anytime: just type & Enter (use @a / @b to target one peer) · /dual-stop to end`);
		}

		run.uiCtx.ui.setWidget(WIDGET_KEY, lines);
	};

	const clearWidget = (ctx: ExtensionContext | undefined): void => {
		if (ctx?.hasUI) ctx.ui.setWidget(WIDGET_KEY, undefined);
	};

	const teardownRun = async (run: ActiveDualRun, completion?: BrokerCompletion): Promise<void> => {
		if (run.closing) return;
		run.closing = true;
		if (activeRun === run) activeRun = null;

		clearWidget(run.uiCtx);
		await Promise.allSettled([run.peerA.stop(), run.peerB.stop(), run.broker.close()]);

		if (!completion) return;

		const summaryLines: string[] = [];
		if (completion.errorMessage) {
			summaryLines.push(`Error: ${completion.errorMessage}`);
		}
		if (completion.summaryA) {
			summaryLines.push(`Peer A (${run.specA.label}):\n${completion.summaryA}`);
		}
		if (completion.summaryB) {
			summaryLines.push(`Peer B (${run.specB.label}):\n${completion.summaryB}`);
		}
		if (!completion.summaryA && !completion.summaryB && !completion.errorMessage) {
			summaryLines.push("Ended before either peer submitted a final summary.");
		}
		summaryLines.push(
			`Stats: ${completion.messagesExchanged} peer message(s), ${formatElapsed(run.startedAt)}, ${run.totalTokens.toLocaleString()} tokens ($${run.totalCost.toFixed(4)}).`,
		);
		if (run.logPath) {
			summaryLines.push(`Transcript saved: ${run.logPath}`);
		}

		const summaryText = summaryLines.join("\n\n");
		appendLog(run.logPath, `## Final Outcome (${completion.reason})\n\n${summaryText}`);

		const details: DualSummaryDetails = {
			modelA: run.specA.label,
			modelB: run.specB.label,
			messagesExchanged: completion.messagesExchanged,
			reason: completion.reason,
			summaryA: completion.summaryA,
			summaryB: completion.summaryB,
			logPath: run.logPath,
		};

		pi.sendMessage(
			{
				customType: CUSTOM_TYPE_SUMMARY,
				content: summaryText,
				display: true,
				details,
			},
			{ triggerTurn: false },
		);
	};

	const pickModelInteractively = async (
		ctx: ExtensionCommandContext,
		title: string,
	): Promise<string | undefined> => {
		const models = ctx.modelRegistry.getAvailable();
		if (models.length === 0) return ctx.ui.input(title, "provider/model");
		const items = models.map((m) => `${m.provider}/${m.id}`);
		return ctx.ui.select(title, items);
	};

	pi.registerMessageRenderer<DualEventDetails>(CUSTOM_TYPE_EVENT, (message, _options, theme) => {
		const text = typeof message.content === "string" ? message.content : "";
		return renderDualEventMessage(message.details, text, theme);
	});

	pi.registerMessageRenderer<DualSummaryDetails>(CUSTOM_TYPE_SUMMARY, (message, _options, theme) => {
		const text = typeof message.content === "string" ? message.content : "";
		return renderDualSummaryMessage(message.details, text, theme);
	});

	// Keep transient peer chatter out of subsequent main-session LLM context; keep only the final summary.
	pi.on("context", (event) => {
		const hasEvents = event.messages.some(
			(msg) => msg.role === "custom" && msg.customType === CUSTOM_TYPE_EVENT,
		);
		if (!hasEvents) return undefined;
		return {
			messages: event.messages.filter(
				(msg) => !(msg.role === "custom" && msg.customType === CUSTOM_TYPE_EVENT),
			),
		};
	});

	// While a dual-agent run is active, plain chat input acts as direct user interjection / answer.
	pi.on("input", (event, ctx) => {
		if (!activeRun || event.source === "extension") return { action: "continue" };
		const trimmed = event.text.trim();
		if (!trimmed || trimmed.startsWith("/")) return { action: "continue" };

		const { target, text } = parseInterjectionTarget(trimmed);
		if (!text) {
			if (ctx.hasUI) ctx.ui.notify("Enter a message after @a or @b.", "warning");
			return { action: "handled" };
		}

		const res = activeRun.broker.injectUserMessage(text, target);
		if (ctx.hasUI) ctx.ui.notify(res.note, "info");
		updateWidget(activeRun);
		return { action: "handled" };
	});

	pi.on("session_start", async (_event, ctx) => {
		if (activeRun) {
			const prev = activeRun;
			await teardownRun(prev);
		}
		clearWidget(ctx);
	});

	pi.on("session_shutdown", async () => {
		if (activeRun) {
			const prev = activeRun;
			await teardownRun(prev);
		}
	});

	pi.registerCommand("dual", {
		description: "Start two equal peer subagents: /dual [<modelA> <modelB>] [--max-messages N] [--no-save] <task>",
		handler: async (args, ctx) => {
			if (activeRun) {
				ctx.ui.notify("A dual-agent session is already running. Type to interject, /dual-status, or /dual-stop.", "warning");
				return;
			}

			const settings = pi.getSettings() as { dualAgent?: DualAgentSettings };
			const parsed = parseDualArgs(args, settings.dualAgent);

			let rawModelA = parsed.modelA;
			let rawModelB = parsed.modelB;
			let task = parsed.task;

			if (!rawModelA && ctx.hasUI) {
				rawModelA = await pickModelInteractively(ctx, "Select Peer A model:");
				if (!rawModelA) return;
			}
			if (!rawModelB && ctx.hasUI) {
				rawModelB = await pickModelInteractively(ctx, "Select Peer B model:");
				if (!rawModelB) return;
			}
			if (!task && ctx.hasUI) {
				task = (await ctx.ui.editor("Enter task for the two peer agents:", ""))?.trim() ?? "";
				if (!task) return;
			}

			if (!rawModelA || !rawModelB || !task) {
				ctx.ui.notify(
					"Usage: /dual <provider/modelA> <provider/modelB> [--max-messages 30] [--no-save] <task>",
					"warning",
				);
				return;
			}

			const specA = parseModelSpec(rawModelA);
			const specB = parseModelSpec(rawModelB);
			const logPath = parsed.saveLog ? resolveLogFilePath(ctx.cwd, parsed.logPath) : undefined;

			let run!: ActiveDualRun;

			const peerCallbacks = {
				onStatusChange: () => {
					if (activeRun === run) updateWidget(run);
				},
				onUsage: (u: { peerId: PeerId; provider: string; model: string; usage: Usage }) => {
					run.totalTokens += u.usage.totalTokens || 0;
					run.totalCost += u.usage.cost?.total || 0;
					pi.appendUsage({
						kind: "dual-agent",
						provider: u.provider,
						model: u.model,
						usage: u.usage,
						note: u.peerId === "a" ? `Peer A (${specA.label})` : `Peer B (${specB.label})`,
					});
					if (activeRun === run) updateWidget(run);
				},
				onSettled: (peerId: PeerId, lastText: string) => {
					run.broker.notifyPeerSettled(peerId, lastText);
					if (activeRun === run) updateWidget(run);
				},
				onExit: (peerId: PeerId, code: number | null, signal: NodeJS.Signals | null, stderr: string) => {
					if (run.closing) return;
					const detail = [
						code !== null ? `exit=${code}` : undefined,
						signal ? `signal=${signal}` : undefined,
						stderr.trim() ? stderr.trim().slice(-300) : undefined,
					]
						.filter(Boolean)
						.join(", ");
					run.broker.notifyPeerExited(peerId, detail || "exited");
				},
				onProtocolError: (peerId: PeerId, message: string) => {
					if (run.closing) return;
					const who = peerId === "a" ? `Peer A (${specA.label})` : `Peer B (${specB.label})`;
					pi.sendMessage(
						{
							customType: CUSTOM_TYPE_EVENT,
							content: `${who}: ${message}`,
							display: true,
							details: { kind: "system", from: "System", to: "Session" } satisfies DualEventDetails,
						},
						{ triggerTurn: false },
					);
				},
			};

			const broker = new DualAgentBroker({
				labelA: specA.label,
				labelB: specB.label,
				maxMessages: parsed.maxMessages,
				adapter: {
					sendToPeer: (peerId, prompt, behavior) => {
						const target = peerId === "a" ? run.peerA : run.peerB;
						return target.sendPrompt(prompt, behavior);
					},
					isPeerIdle: (peerId) => {
						const target = peerId === "a" ? run.peerA : run.peerB;
						return target.getStatus() === "idle";
					},
					isPeerAlive: (peerId) => {
						const target = peerId === "a" ? run.peerA : run.peerB;
						return target.isAlive();
					},
				},
				hooks: {
					onEvent: (details, content) => {
						const heading =
							details.kind === "peer_message"
								? `### #${details.messageNumber ?? ""} ${details.from} → ${details.to}`
								: `### ${details.from} → ${details.to} (${details.kind})`;
						appendLog(logPath, `${heading}\n\n${content}`);
						pi.sendMessage(
							{
								customType: CUSTOM_TYPE_EVENT,
								content,
								display: true,
								details,
							},
							{ triggerTurn: false },
						);
					},
					onStateChange: () => {
						if (activeRun === run) updateWidget(run);
					},
					onComplete: (completion) => {
						void teardownRun(run, completion);
					},
				},
			});

			const brokerUrl = await broker.start();

			const baseEnv = {
				[ENV_ROLE]: "peer",
				[ENV_BROKER_URL]: brokerUrl,
				[ENV_BROKER_TOKEN]: broker.token,
				[ENV_TASK]: task,
			};

			const peerA = new RpcPeerProcess({
				peerId: "a",
				modelSpec: specA,
				cwd: ctx.cwd,
				env: {
					...baseEnv,
					[ENV_PEER_ID]: "a",
					[ENV_PEER_NAME]: specA.label,
					[ENV_OTHER_NAME]: specB.label,
				},
				callbacks: peerCallbacks,
			});

			const peerB = new RpcPeerProcess({
				peerId: "b",
				modelSpec: specB,
				cwd: ctx.cwd,
				env: {
					...baseEnv,
					[ENV_PEER_ID]: "b",
					[ENV_PEER_NAME]: specB.label,
					[ENV_OTHER_NAME]: specA.label,
				},
				callbacks: peerCallbacks,
			});

			run = {
				task,
				specA,
				specB,
				broker,
				peerA,
				peerB,
				logPath,
				startedAt: Date.now(),
				totalTokens: 0,
				totalCost: 0,
				uiCtx: ctx,
				closing: false,
			};
			activeRun = run;

			appendLog(
				logPath,
				`# Dual-Agent P2P Session\n\n- **Peer A**: ${specA.label}\n- **Peer B**: ${specB.label}\n- **CWD**: ${ctx.cwd}\n- **Task**: ${task}`,
			);

			peerA.start();
			peerB.start();

			pi.sendMessage(
				{
					customType: CUSTOM_TYPE_EVENT,
					content:
						`Started equal-peer collaboration:\n` +
						`- Peer A: ${specA.label}\n` +
						`- Peer B: ${specB.label}\n` +
						`- Task: ${task}\n` +
						`Type directly anytime to interject (@a / @b to target one peer), or /dual-stop to end.`,
					display: true,
					details: { kind: "system", from: "System", to: "Session" } satisfies DualEventDetails,
				},
				{ triggerTurn: false },
			);

			peerA.sendPrompt(
				buildInitialPeerPrompt({ peerId: "a", selfLabel: specA.label, otherLabel: specB.label, task }),
				"followUp",
			);
			peerB.sendPrompt(
				buildInitialPeerPrompt({ peerId: "b", selfLabel: specB.label, otherLabel: specA.label, task }),
				"followUp",
			);

			updateWidget(run);
		},
	});

	pi.registerCommand("dual-say", {
		description: "Interject into the active dual-agent discussion: /dual-say [@a|@b] <message>",
		handler: async (args, ctx) => {
			if (!activeRun) {
				ctx.ui.notify("No dual-agent session is currently running.", "warning");
				return;
			}
			const { target, text } = parseInterjectionTarget(args);
			if (!text) {
				ctx.ui.notify("Usage: /dual-say [@a|@b] <message>", "warning");
				return;
			}
			const res = activeRun.broker.injectUserMessage(text, target);
			ctx.ui.notify(res.note, "info");
			updateWidget(activeRun);
		},
	});

	pi.registerCommand("dual-reply", {
		description: "Reply to a pending ask_user question from either peer: /dual-reply <answer>",
		handler: async (args, ctx) => {
			if (!activeRun) {
				ctx.ui.notify("No dual-agent session is currently running.", "warning");
				return;
			}
			const text = args.trim();
			if (!text) {
				ctx.ui.notify("Usage: /dual-reply <answer>", "warning");
				return;
			}
			const res = activeRun.broker.injectUserMessage(text, "both");
			ctx.ui.notify(res.note, "info");
			updateWidget(activeRun);
		},
	});

	pi.registerCommand("dual-more", {
		description: "Increase the peer message soft budget and resume if paused: /dual-more [extra=20]",
		handler: async (args, ctx) => {
			if (!activeRun) {
				ctx.ui.notify("No dual-agent session is currently running.", "warning");
				return;
			}
			const parsed = Number.parseInt(args.trim(), 10);
			const extra = Number.isFinite(parsed) && parsed > 0 ? parsed : 20;
			const nextLimit = activeRun.broker.grantMoreMessages(extra);
			ctx.ui.notify(`Dual-agent soft message budget raised to ${nextLimit}.`, "info");
			updateWidget(activeRun);
		},
	});

	pi.registerCommand("dual-status", {
		description: "Show status, token usage, and transcript path for the active dual-agent run",
		handler: async (_args, ctx) => {
			if (!activeRun) {
				ctx.ui.notify("No dual-agent session is currently running.", "info");
				return;
			}
			const snap = activeRun.broker.getSnapshot();
			const info = [
				`Peer A (${activeRun.specA.label}): ${formatStatusBadge(activeRun.peerA.getStatus(), snap.doneA)}`,
				`Peer B (${activeRun.specB.label}): ${formatStatusBadge(activeRun.peerB.getStatus(), snap.doneB)}`,
				`Messages: ${snap.messagesExchanged}/${snap.maxMessages}${snap.pausedAtLimit ? " (PAUSED)" : ""}`,
				`Elapsed: ${formatElapsed(activeRun.startedAt)}, Usage: ${activeRun.totalTokens.toLocaleString()} tokens ($${activeRun.totalCost.toFixed(4)})`,
				activeRun.logPath ? `Transcript: ${activeRun.logPath}` : undefined,
			]
				.filter(Boolean)
				.join("\n");
			ctx.ui.notify(info, "info");
		},
	});

	pi.registerCommand("dual-stop", {
		description: "Gracefully stop the active dual-agent collaboration",
		handler: async (_args, ctx) => {
			if (!activeRun) {
				ctx.ui.notify("No dual-agent session is currently running.", "info");
				return;
			}
			activeRun.broker.stopByUser();
			ctx.ui.notify("Stopping dual-agent collaboration...", "info");
		},
	});
}
