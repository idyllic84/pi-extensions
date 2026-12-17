/**
 * Child-process side of the dual-agent extension.
 *
 * Activated only when `PI_DUAL_ROLE=peer`. Registers the three symmetric P2P
 * tools (`send_to_peer`, `ask_user`, `signal_done`) and appends the equal-peer
 * collaboration instructions to the system prompt.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	buildPeerSystemPrompt,
	ENV_BROKER_TOKEN,
	ENV_BROKER_URL,
	ENV_OTHER_NAME,
	ENV_PEER_ID,
	ENV_PEER_NAME,
	ENV_TASK,
	type PeerId,
} from "./protocol.ts";

async function postBroker(
	brokerUrl: string,
	token: string,
	route: string,
	payload: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<Record<string, unknown>> {
	const response = await fetch(`${brokerUrl}${route}`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${token}`,
			"content-type": "application/json",
		},
		body: JSON.stringify(payload),
		signal,
	});
	const data = (await response.json()) as Record<string, unknown>;
	if (!response.ok) {
		throw new Error(typeof data.error === "string" ? data.error : `Broker HTTP ${response.status}`);
	}
	return data;
}

export function registerPeerExtension(pi: ExtensionAPI): void {
	const rawPeerId = process.env[ENV_PEER_ID];
	const peerId: PeerId = rawPeerId === "b" ? "b" : "a";
	const selfLabel = process.env[ENV_PEER_NAME] ?? (peerId === "a" ? "Peer A" : "Peer B");
	const otherLabel = process.env[ENV_OTHER_NAME] ?? (peerId === "a" ? "Peer B" : "Peer A");
	const brokerUrl = process.env[ENV_BROKER_URL] ?? "";
	const brokerToken = process.env[ENV_BROKER_TOKEN] ?? "";
	const task = process.env[ENV_TASK] ?? "";

	if (!brokerUrl || !brokerToken) return;

	const peerPromptAddon = buildPeerSystemPrompt({ peerId, selfLabel, otherLabel, task });

	pi.on("before_agent_start", (event) => {
		return {
			systemPrompt: `${event.systemPrompt}\n\n${peerPromptAddon}`,
		};
	});

	pi.registerTool({
		name: "send_to_peer",
		label: "Send to Peer",
		description: `Send a direct peer-to-peer message to your equal collaborator (${otherLabel}). Use this to negotiate division of labor, workspace/file ownership, verification plans, and findings.`,
		parameters: Type.Object({
			message: Type.String({ description: "The message to send to your peer." }),
			urgent: Type.Optional(
				Type.Boolean({
					description: "If true, deliver as a steering interruption instead of waiting for your peer's current run to finish.",
				}),
			),
		}),
		async execute(_toolCallId, params, signal) {
			const data = await postBroker(
				brokerUrl,
				brokerToken,
				"/send",
				{ peerId, message: params.message, urgent: params.urgent === true },
				signal,
			);
			const note = typeof data.note === "string" ? data.note : "Sent.";
			return { content: [{ type: "text", text: note }], details: data };
		},
	});

	pi.registerTool({
		name: "ask_user",
		label: "Ask User",
		description:
			"Ask the human user a clarifying question when you and your peer agree you need user input. Blocks until the user responds and shares the answer with both peers.",
		parameters: Type.Object({
			question: Type.String({ description: "Clear, concise question for the human user." }),
		}),
		async execute(_toolCallId, params, signal) {
			const data = await postBroker(
				brokerUrl,
				brokerToken,
				"/ask-user",
				{ peerId, question: params.question },
				signal,
			);
			const answer = typeof data.answer === "string" ? data.answer : "";
			return {
				content: [{ type: "text", text: `User answered: ${answer}` }],
				details: { question: params.question, answer },
			};
		},
	});

	pi.registerTool({
		name: "signal_done",
		label: "Signal Done",
		description:
			"Vote to conclude the collaboration once the user's request is completely fulfilled and verified. Both peers must call signal_done to end the session.",
		parameters: Type.Object({
			summary: Type.String({
				description: "Concise summary of what was accomplished, verified, and any caveats for the user.",
			}),
		}),
		async execute(_toolCallId, params, signal) {
			const data = await postBroker(
				brokerUrl,
				brokerToken,
				"/signal-done",
				{ peerId, summary: params.summary },
				signal,
			);
			const note = typeof data.note === "string" ? data.note : "Completion recorded.";
			return { content: [{ type: "text", text: note }], details: data };
		},
	});
}
