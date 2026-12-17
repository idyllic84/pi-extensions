import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type BrokerCompletion, DualAgentBroker } from "./broker.ts";
import {
	buildInitialPeerPrompt,
	buildPeerSystemPrompt,
	type DualEventDetails,
	parseDualArgs,
	parseInterjectionTarget,
	parseModelSpec,
	type PeerId,
} from "./protocol.ts";

function createTestHarness(maxMessages = 10, idleWatchdogMs = 50) {
	const delivered: Array<{ peerId: PeerId; prompt: string; behavior: "followUp" | "steer" }> = [];
	const events: Array<{ details: DualEventDetails; content: string }> = [];
	const idle: Record<PeerId, boolean> = { a: false, b: false };
	let completed: BrokerCompletion | null = null;

	const broker = new DualAgentBroker({
		labelA: "anthropic/claude-opus-5.5",
		labelB: "openai/gpt-6.2-sol",
		maxMessages,
		idleWatchdogMs,
		adapter: {
			sendToPeer: (peerId, prompt, behavior) => {
				delivered.push({ peerId, prompt, behavior });
				idle[peerId] = false;
				return true;
			},
			isPeerIdle: (peerId) => idle[peerId],
			isPeerAlive: () => true,
		},
		hooks: {
			onEvent: (details, content) => events.push({ details, content }),
			onStateChange: () => {},
			onComplete: (result) => {
				completed = result;
			},
		},
	});

	return {
		broker,
		delivered,
		events,
		idle,
		getCompleted: () => completed,
	};
}

describe("dual-agent protocol parsing", () => {
	it("parses provider/model[:thinking] specs", () => {
		assert.deepEqual(parseModelSpec("anthropic/claude-opus-5.5"), {
			label: "anthropic/claude-opus-5.5",
			provider: "anthropic",
			model: "claude-opus-5.5",
			thinking: undefined,
		});
		assert.deepEqual(parseModelSpec("openai/gpt-6.2-sol:high"), {
			label: "openai/gpt-6.2-sol:high",
			provider: "openai",
			model: "gpt-6.2-sol",
			thinking: "high",
		});
	});

	it("parses /dual positional models, flags, and defaults", () => {
		const a = parseDualArgs("anthropic/claude-opus-5.5 openai/gpt-6.2-sol --max-messages 12 --no-save fix auth");
		assert.equal(a.modelA, "anthropic/claude-opus-5.5");
		assert.equal(a.modelB, "openai/gpt-6.2-sol");
		assert.equal(a.maxMessages, 12);
		assert.equal(a.saveLog, false);
		assert.equal(a.task, "fix auth");

		const b = parseDualArgs("refactor parser", {
			modelA: "anthropic/claude-opus-5.5",
			modelB: "openai/gpt-6.2-sol",
		});
		assert.equal(b.modelA, "anthropic/claude-opus-5.5");
		assert.equal(b.modelB, "openai/gpt-6.2-sol");
		assert.equal(b.task, "refactor parser");
	});

	it("parses user interjection targets (@a, @b, default both)", () => {
		assert.deepEqual(parseInterjectionTarget("please add unit tests"), {
			target: "both",
			text: "please add unit tests",
		});
		assert.deepEqual(parseInterjectionTarget("@a focus on backend"), {
			target: "a",
			text: "focus on backend",
		});
		assert.deepEqual(parseInterjectionTarget("@b: check edge cases"), {
			target: "b",
			text: "check edge cases",
		});
	});

	it("loads editable prompt files and substitutes template variables", () => {
		const sys = buildPeerSystemPrompt({
			peerId: "a",
			selfLabel: "anthropic/claude-opus-5.5",
			otherLabel: "openai/gpt-6.2-sol",
			task: "Add PKCE support",
		});
		assert.match(sys, /\*\*Peer A\*\* \(anthropic\/claude-opus-5\.5\)/);
		assert.match(sys, /\*\*Peer B\*\* \(openai\/gpt-6\.2-sol\)/);
		assert.match(sys, /Add PKCE support/);
		assert.doesNotMatch(sys, /\{\{selfTag\}\}|\{\{task\}\}/);

		const openA = buildInitialPeerPrompt({
			peerId: "a",
			selfLabel: "model-a",
			otherLabel: "model-b",
			task: "Build feature X",
		});
		const openB = buildInitialPeerPrompt({
			peerId: "b",
			selfLabel: "model-b",
			otherLabel: "model-a",
			task: "Build feature X",
		});
		assert.match(openA, /\*\*Peer A\*\* \(model-a\), collaborating with \*\*Peer B\*\* \(model-b\)/);
		assert.match(openB, /\*\*Peer B\*\* \(model-b\), collaborating with \*\*Peer A\*\* \(model-a\)/);
		// Verify both peers use the exact same symmetric opening template.
		assert.equal(
			openA.replaceAll("Peer A", "X").replaceAll("Peer B", "Y").replaceAll("model-a", "MX").replaceAll("model-b", "MY"),
			openB.replaceAll("Peer B", "X").replaceAll("Peer A", "Y").replaceAll("model-b", "MX").replaceAll("model-a", "MY"),
		);
	});
});

describe("dual-agent broker coordination", () => {
	it("routes peer messages and requires mutual signal_done consensus", () => {
		const h = createTestHarness();

		const m1 = h.broker.handlePeerMessage("a", "Let's split work by folder.");
		assert.equal(m1.delivered, true);
		assert.equal(h.delivered.at(-1)?.peerId, "b");
		assert.equal(h.delivered.at(-1)?.behavior, "followUp");

		// Peer A signals done -> not finalized yet, Peer B notified.
		const d1 = h.broker.handleSignalDone("a", "All tests pass.");
		assert.equal(d1.finalized, false);
		assert.equal(h.getCompleted(), null);
		assert.equal(h.delivered.at(-1)?.peerId, "b");

		// Peer B raises a follow-up concern -> reopens consensus and clears Peer A's done vote.
		h.broker.handlePeerMessage("b", "Wait, edge case X is still broken.", true);
		assert.equal(h.delivered.at(-1)?.peerId, "a");
		assert.equal(h.delivered.at(-1)?.behavior, "steer");
		assert.equal(h.broker.getSnapshot().doneA, false);

		// Now both peers agree and signal done.
		assert.equal(h.broker.handleSignalDone("a", "Fixed X and verified.").finalized, false);
		assert.equal(h.broker.handleSignalDone("b", "Confirmed X is fixed.").finalized, true);
		assert.equal(h.getCompleted()?.reason, "consensus");
		assert.equal(h.getCompleted()?.messagesExchanged, 2);
	});

	it("handles ask_user, answers it via user input, and syncs answer to the other peer", async () => {
		const h = createTestHarness();
		const pendingAnswer = h.broker.handleAskUser("b", "Should we support legacy tokens?");

		assert.equal(h.broker.getSnapshot().pendingQuestion?.question, "Should we support legacy tokens?");
		const reply = h.broker.injectUserMessage("No, drop legacy tokens.", "both");
		assert.equal(reply.kind, "answered");

		const answer = await pendingAnswer;
		assert.equal(answer, "No, drop legacy tokens.");
		// Peer A also receives the answer automatically.
		assert.equal(h.delivered.at(-1)?.peerId, "a");
		assert.match(h.delivered.at(-1)?.prompt ?? "", /No, drop legacy tokens\./);
	});

	it("broadcasts mid-session user interjections with steer and supports @a / @b targeting", () => {
		const h = createTestHarness();
		h.broker.handleSignalDone("a", "Draft done");

		// Interjection to both clears pending done vote and steers both peers.
		const res = h.broker.injectUserMessage("Also update README.", "both");
		assert.equal(res.kind, "broadcast");
		assert.equal(h.broker.getSnapshot().doneA, false);
		const lastTwo = h.delivered.slice(-2);
		assert.deepEqual(
			lastTwo.map((x) => [x.peerId, x.behavior]),
			[
				["a", "steer"],
				["b", "steer"],
			],
		);

		// Directed interjection to @b only.
		h.broker.injectUserMessage("Run the integration tests too.", "b");
		assert.equal(h.delivered.at(-1)?.peerId, "b");
	});

	it("pauses at soft message budget and flushes held message on /dual-more", () => {
		const h = createTestHarness(1);
		assert.equal(h.broker.handlePeerMessage("a", "msg 1").delivered, true);
		const held = h.broker.handlePeerMessage("b", "msg 2");
		assert.equal(held.delivered, false);
		assert.equal(h.broker.getSnapshot().pausedAtLimit, true);

		const newLimit = h.broker.grantMoreMessages(5);
		assert.equal(newLimit, 6);
		assert.equal(h.broker.getSnapshot().pausedAtLimit, false);
		assert.equal(h.broker.getSnapshot().messagesExchanged, 2);
		assert.equal(h.delivered.at(-1)?.peerId, "a");
		assert.match(h.delivered.at(-1)?.prompt ?? "", /msg 2/);
	});

	it("nudges an idle peer that forgot to call send_to_peer or signal_done", async () => {
		const h = createTestHarness(10, 30);
		h.idle.a = true;
		h.idle.b = true;
		h.broker.notifyPeerSettled("a", "I think we should split the files this way.");
		await new Promise((r) => setTimeout(r, 80));
		assert.equal(h.delivered.at(-1)?.peerId, "a");
		assert.match(h.delivered.at(-1)?.prompt ?? "", /System reminder/);
		await h.broker.close();
	});

	it("accepts authenticated HTTP requests from child peer tools", async () => {
		const h = createTestHarness(10);
		const baseUrl = await h.broker.start();
		try {
			const unauth = await fetch(`${baseUrl}/send`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ peerId: "a", message: "hi" }),
			});
			assert.equal(unauth.status, 401);

			const ok = await fetch(`${baseUrl}/send`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${h.broker.token}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({ peerId: "a", message: "Hello peer B over HTTP" }),
			});
			assert.equal(ok.status, 200);
			const json = (await ok.json()) as { delivered: boolean };
			assert.equal(json.delivered, true);
			assert.equal(h.delivered.at(-1)?.peerId, "b");
		} finally {
			await h.broker.close();
		}
	});
});
