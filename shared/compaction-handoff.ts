import type { SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";

/** Synchronous preparation handshake, before a summary provider reads the cut point. */
export const PREPARE_COMPACTION = "pi:prepare-compaction";

export interface CompactionHandoff {
	manager: object;
	event: SessionBeforeCompactEvent;
	cancel?: boolean;
}
