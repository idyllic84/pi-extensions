/**
 * Hysteresis-based image pruning for multi-turn agent contexts.
 *
 * Instead of evicting one image per turn (which mutates the earliest message
 * and invalidates the entire prompt cache on every new image), this pruner
 * waits until active images exceed `maxImages`, then batch-evicts the oldest
 * images down to `keepImages` and remembers those evicted slots so the prompt
 * prefix stays stable across subsequent turns.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";

export interface ImageLimitPolicy {
	/** Maximum images allowed in a single outgoing request. `undefined` disables pruning. */
	maxImages: number | undefined;
	/** Number of newest images to retain when a batch eviction triggers. */
	keepImages: number;
}

export interface PruneResult {
	messages: AgentMessage[];
	/** Total images present in the input messages. */
	totalImages: number;
	/** Images remaining in the outgoing messages. */
	keptImages: number;
	/** Total images replaced with placeholders in this request. */
	omittedImages: number;
	/** Number of newly evicted images triggered on this call. */
	newlyEvicted: number;
}

interface ImageSlot {
	msgIndex: number;
	blockIndex: number;
	key: string;
}

type MessageWithArrayContent = Extract<AgentMessage, { content: unknown }> & {
	role: "user" | "toolResult" | "custom";
	content: (TextContent | ImageContent)[];
	timestamp: number;
	toolCallId?: string;
};

function isImageBearingMessage(message: AgentMessage): message is MessageWithArrayContent {
	return (
		(message.role === "user" || message.role === "toolResult" || message.role === "custom") &&
		Array.isArray(message.content)
	);
}

/** Default low-watermark when only `maxImages` is specified. */
export function defaultKeepImages(maxImages: number): number {
	if (maxImages <= 0) return 0;
	if (maxImages === 1) return 1;
	return Math.max(1, Math.floor(maxImages / 2));
}

/** Normalize a `(maxImages, keepImages)` pair into a valid policy. */
export function normalizeImageLimitPolicy(
	maxImages: number | undefined,
	keepImages?: number,
): ImageLimitPolicy {
	if (maxImages === undefined || !Number.isFinite(maxImages)) {
		return { maxImages: undefined, keepImages: 0 };
	}
	const max = Math.max(0, Math.floor(maxImages));
	const rawKeep = keepImages !== undefined && Number.isFinite(keepImages) ? Math.floor(keepImages) : defaultKeepImages(max);
	const keep = Math.max(0, Math.min(max, rawKeep));
	return { maxImages: max, keepImages: keep };
}

function buildSlotKey(message: MessageWithArrayContent, blockIndex: number, occurrence: number): string {
	const idPart = message.role === "toolResult" && message.toolCallId ? message.toolCallId : String(message.timestamp);
	return `${message.role}:${idPart}:${occurrence}:${blockIndex}`;
}

function placeholderText(maxImages: number): string {
	return maxImages === 0
		? "[Image omitted: image limit is set to 0]"
		: `[Image omitted to stay within the ${maxImages}-image limit]`;
}

/**
 * Stateful pruner that keeps evicted image keys across turns in a session
 * to preserve prompt-cache prefix stability.
 */
export class SessionImagePruner {
	private prunedKeys = new Set<string>();

	reset(): void {
		this.prunedKeys.clear();
	}

	getPrunedCount(): number {
		return this.prunedKeys.size;
	}

	prune(messages: AgentMessage[], policy: ImageLimitPolicy): PruneResult {
		const slots: ImageSlot[] = [];
		const occurrenceByMessageId = new Map<string, number>();

		for (let msgIndex = 0; msgIndex < messages.length; msgIndex++) {
			const message = messages[msgIndex];
			if (!isImageBearingMessage(message)) continue;
			const baseId =
				message.role === "toolResult" && message.toolCallId
					? `${message.role}:${message.toolCallId}`
					: `${message.role}:${message.timestamp}`;
			const occurrence = occurrenceByMessageId.get(baseId) ?? 0;
			occurrenceByMessageId.set(baseId, occurrence + 1);

			for (let blockIndex = 0; blockIndex < message.content.length; blockIndex++) {
				if (message.content[blockIndex]?.type === "image") {
					slots.push({
						msgIndex,
						blockIndex,
						key: buildSlotKey(message, blockIndex, occurrence),
					});
				}
			}
		}

		// Drop stale keys for messages removed by compaction or /tree navigation.
		const presentKeys = new Set(slots.map((slot) => slot.key));
		for (const key of this.prunedKeys) {
			if (!presentKeys.has(key)) {
				this.prunedKeys.delete(key);
			}
		}

		if (policy.maxImages === undefined || slots.length === 0) {
			return {
				messages,
				totalImages: slots.length,
				keptImages: slots.length,
				omittedImages: 0,
				newlyEvicted: 0,
			};
		}

		const activeSlots = slots.filter((slot) => !this.prunedKeys.has(slot.key));
		let newlyEvicted = 0;

		if (activeSlots.length > policy.maxImages) {
			const targetKeep = Math.min(policy.keepImages, policy.maxImages);
			const evictCount = activeSlots.length - targetKeep;
			for (let i = 0; i < evictCount; i++) {
				this.prunedKeys.add(activeSlots[i].key);
				newlyEvicted++;
			}
		}

		if (this.prunedKeys.size === 0) {
			return {
				messages,
				totalImages: slots.length,
				keptImages: slots.length,
				omittedImages: 0,
				newlyEvicted: 0,
			};
		}

		const prunedByMsg = new Map<number, Set<number>>();
		for (const slot of slots) {
			if (!this.prunedKeys.has(slot.key)) continue;
			let indices = prunedByMsg.get(slot.msgIndex);
			if (!indices) {
				indices = new Set<number>();
				prunedByMsg.set(slot.msgIndex, indices);
			}
			indices.add(slot.blockIndex);
		}

		const note = placeholderText(policy.maxImages);
		const nextMessages = messages.map((message, msgIndex) => {
			const blockIndices = prunedByMsg.get(msgIndex);
			if (!blockIndices || !isImageBearingMessage(message)) return message;
			const nextContent = message.content.map((block, blockIndex): TextContent | ImageContent =>
				blockIndices.has(blockIndex) ? { type: "text", text: note } : block,
			);
			return { ...message, content: nextContent };
		});

		const omittedImages = this.prunedKeys.size;
		return {
			messages: nextMessages,
			totalImages: slots.length,
			keptImages: slots.length - omittedImages,
			omittedImages,
			newlyEvicted,
		};
	}
}
