/** Internal Matrix SDK adapter port. */

import type { MatrixConfig } from "./types.js";

export interface MatrixInboundEvent {
	roomId: string;
	sender: string;
	eventId: string;
	timestampMs: number;
	content: Record<string, unknown>;
	isHistorical: boolean;
	isLocalEcho: boolean;
}

export interface MatrixMembershipEvent {
	roomId: string;
	sender?: string;
	userId: string;
	membership: "invite" | "join" | "leave" | "ban" | string;
}

export interface SyncStateStore {
	load(): Promise<string | null>;
	save(token: string): Promise<void>;
	reset(): Promise<void>;
}

export interface MatrixClientAdapter {
	start(config: MatrixConfig, callbacks: MatrixAdapterCallbacks): Promise<void>;
	stop(): Promise<void>;
	joinRoom(roomId: string): Promise<void>;
	leaveRoom(roomId: string): Promise<void>;
	sendMessage(roomId: string, content: Record<string, unknown>): Promise<{ eventId: string }>;
	isConnected(): boolean;
	flushCursor?(): Promise<void>;
	crypto: { decryptMedia(file: Record<string, unknown>): Promise<Buffer> } | null;
}

export interface MatrixAdapterCallbacks {
	onMembership(event: MatrixMembershipEvent): void | Promise<void>;
	onMessage(event: MatrixInboundEvent): void | Promise<void>;
	onLog?(message: string, level: "info" | "warning" | "error"): void;
	onConnectionChange?(connected: boolean): void;
}
