import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { defaultKeepImages, normalizeImageLimitPolicy, SessionImagePruner } from "./prune.ts";

function userWithImages(timestamp: number, count: number, text = "msg"): AgentMessage {
	return {
		role: "user",
		timestamp,
		content: [
			{ type: "text", text },
			...Array.from({ length: count }, (_, i) => ({
				type: "image" as const,
				data: `img-${timestamp}-${i}`,
				mimeType: "image/png",
			})),
		],
	};
}

function toolResultWithImage(timestamp: number, toolCallId: string): AgentMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "read",
		isError: false,
		timestamp,
		content: [
			{ type: "text", text: "Read image file [image/png]" },
			{ type: "image", data: `tool-${toolCallId}`, mimeType: "image/png" },
		],
	};
}

function countImages(messages: AgentMessage[]): number {
	let n = 0;
	for (const msg of messages) {
		if (!("content" in msg) || !Array.isArray(msg.content)) continue;
		for (const block of msg.content) {
			if (block.type === "image") n++;
		}
	}
	return n;
}

describe("image-limit pruner", () => {
	it("computes sensible default low-watermarks", () => {
		assert.equal(defaultKeepImages(0), 0);
		assert.equal(defaultKeepImages(1), 1);
		assert.equal(defaultKeepImages(2), 1);
		assert.equal(defaultKeepImages(10), 5);
		assert.deepEqual(normalizeImageLimitPolicy(10, 99), { maxImages: 10, keepImages: 5 <= 10 ? 10 : 5 });
	});

	it("keeps prompt prefix stable via hysteresis batch eviction", () => {
		const pruner = new SessionImagePruner();
		const policy = normalizeImageLimitPolicy(4, 2);

		// Turns 1..4: 4 images total -> at limit, zero evictions, original reference returned.
		const m1 = userWithImages(1, 1, "t1");
		const m2 = toolResultWithImage(2, "call_2");
		const m3 = userWithImages(3, 1, "t3");
		const m4 = toolResultWithImage(4, "call_4");
		const r4 = pruner.prune([m1, m2, m3, m4], policy);
		assert.equal(r4.keptImages, 4);
		assert.equal(r4.omittedImages, 0);
		assert.equal(r4.newlyEvicted, 0);

		// Turn 5: 5th image crosses max=4 -> batch evict oldest 3 so newest 2 remain.
		const m5 = userWithImages(5, 1, "t5");
		const r5 = pruner.prune([m1, m2, m3, m4, m5], policy);
		assert.equal(r5.keptImages, 2);
		assert.equal(r5.omittedImages, 3);
		assert.equal(r5.newlyEvicted, 3);
		assert.equal(countImages(r5.messages), 2);
		assert.equal(countImages([r5.messages[0], r5.messages[1], r5.messages[2]]), 0);
		assert.equal(countImages([r5.messages[3], r5.messages[4]]), 2);

		// Turn 6: 6th image arrives -> active images become 3 (<= max=4), NO new eviction!
		// Prefix [0..4] stays byte-for-byte identical for prompt caching.
		const m6 = userWithImages(6, 1, "t6");
		const r6 = pruner.prune([m1, m2, m3, m4, m5, m6], policy);
		assert.equal(r6.keptImages, 3);
		assert.equal(r6.omittedImages, 3);
		assert.equal(r6.newlyEvicted, 0);
		assert.deepEqual(r6.messages.slice(0, 5), r5.messages);

		// Turn 7: 7th image arrives -> active images become 4 (<= max=4), still NO new eviction!
		const m7 = userWithImages(7, 1, "t7");
		const r7 = pruner.prune([m1, m2, m3, m4, m5, m6, m7], policy);
		assert.equal(r7.keptImages, 4);
		assert.equal(r7.omittedImages, 3);
		assert.equal(r7.newlyEvicted, 0);
		assert.deepEqual(r7.messages.slice(0, 6), r6.messages);

		// Turn 8: 8th image crosses max=4 -> batch evict 3 more, keeping newest 2 (m7, m8).
		const m8 = userWithImages(8, 1, "t8");
		const r8 = pruner.prune([m1, m2, m3, m4, m5, m6, m7, m8], policy);
		assert.equal(r8.keptImages, 2);
		assert.equal(r8.omittedImages, 6);
		assert.equal(r8.newlyEvicted, 3);
		assert.equal(countImages(r8.messages), 2);
	});

	it("handles maxImages=1 (strictly last image only) and maxImages=0 (no images)", () => {
		const pruner1 = new SessionImagePruner();
		const m1 = userWithImages(1, 1);
		const m2 = userWithImages(2, 1);
		const res1 = pruner1.prune([m1, m2], normalizeImageLimitPolicy(1));
		assert.equal(res1.keptImages, 1);
		assert.equal(countImages([res1.messages[0]]), 0);
		assert.equal(countImages([res1.messages[1]]), 1);

		const pruner0 = new SessionImagePruner();
		const res0 = pruner0.prune([m1, m2], normalizeImageLimitPolicy(0));
		assert.equal(res0.keptImages, 0);
		assert.equal(res0.omittedImages, 2);
		assert.equal(countImages(res0.messages), 0);
	});

	it("forgets evicted keys removed by compaction or /tree navigation", () => {
		const pruner = new SessionImagePruner();
		const policy = normalizeImageLimitPolicy(2, 1);
		const m1 = userWithImages(1, 1);
		const m2 = userWithImages(2, 1);
		const m3 = userWithImages(3, 1);
		pruner.prune([m1, m2, m3], policy);
		assert.equal(pruner.getPrunedCount(), 2);

		// Compaction drops m1 and m2; only m3 and a new m4 remain.
		const m4 = userWithImages(4, 1);
		const afterCompact = pruner.prune([m3, m4], policy);
		assert.equal(pruner.getPrunedCount(), 0);
		assert.equal(afterCompact.keptImages, 2);
	});
});
