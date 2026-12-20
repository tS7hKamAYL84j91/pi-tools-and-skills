import type { VoiceOwner } from "../../lib/voice.js";
import { isMatrixSuppressed } from "./config.js";
import type { MatrixConfig } from "./types.js";
import { openVoiceStdio, type TrustedLocalSfuPolicy, type TrustedLocalVoiceJoin, type VoiceJoin } from "./voice-stdio.js";

/**
 * @public
 * Trusted Matrix adapter. The broker authenticates the call/device/room and
 * binds its LiveKit peer before accept. Share the same voice owner with all
 * other adapters; this adapter never registers a model tool or messaging route.
 */
export function bindPiMatrixVoice(
	voice: Pick<VoiceOwner, "open">,
	options: {
		readonly enabled?: boolean;
		readonly operatorMxid: string;
		readonly trustedLocalSfu?: TrustedLocalSfuPolicy;
		readonly matrix: Pick<MatrixConfig, "roomId" | "sharedRoomId"> & { readonly trustedSenders: readonly string[] };
	},
	launch: Parameters<typeof openVoiceStdio>[0],
	openBackend = openVoiceStdio,
) {
	let lease: ReturnType<typeof voice.open>;
	let closed = false;
	return {
		accept(peer: { roomId: string; senderMxid: string }, join: VoiceJoin | TrustedLocalVoiceJoin, onDisconnect?: () => void, readyBy?: number, preassignedRoom?: string): { hangup(): void } | undefined {
			if (closed || options.enabled !== true || isMatrixSuppressed()) return;
			const { operatorMxid, matrix, trustedLocalSfu } = options;
			const admission = trustedLocalSfu && typeof readyBy === "number" ? {
				...trustedLocalSfu, sfuRoom: trustedLocalSfu.sfuRoom ?? preassignedRoom, readyBy,
			} : undefined;
			if (trustedLocalSfu && (!admission?.sfuRoom || !Number.isSafeInteger(admission.readyBy) || admission.readyBy <= Date.now())) return;
			if (!matrix.roomId || peer.roomId !== matrix.roomId || peer.roomId === matrix.sharedRoomId ||
				peer.senderMxid !== operatorMxid || !/^@[^:\s]+:[^\s]+$/.test(operatorMxid) || !matrix.trustedSenders.includes(operatorMxid)) return;
			const call = voice.open((hooks) => openBackend(launch, join, {
				...hooks,
				disconnected() {
					hooks.disconnected();
					onDisconnect?.();
				},
			}, undefined, admission));
			if (!call) return;
			if (closed) {
				call.hangup();
				return;
			}
			lease = call;
			return call;
		},
		close() {
			closed = true;
			lease?.hangup();
			lease = undefined;
		},
	};
}
