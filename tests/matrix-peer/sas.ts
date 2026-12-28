import { VerificationPhase, type VerificationRequest } from "matrix-js-sdk/lib/crypto-api/index.js";

type Request = Pick<VerificationRequest, "initiatedByMe" | "otherUserId" | "otherDeviceId" | "transactionId" | "pending" | "phase">;

export function requestGate(request: Request, peer: { userId: string; deviceId: string }, transaction?: string) {
	if (!request.initiatedByMe) return "sas-initiator";
	if (!request.transactionId || (transaction !== undefined && request.transactionId !== transaction)) return "sas-transaction";
	if (request.otherUserId !== peer.userId) return "sas-user";
	if (!request.pending) return "sas-inactive";
	// Rust reports no responder until Ready, even after a successful targeted request PUT.
	if (request.otherDeviceId !== undefined && request.otherDeviceId !== peer.deviceId) return "sas-wrong-device";
	if ((transaction !== undefined || request.phase !== VerificationPhase.Requested) && request.otherDeviceId !== peer.deviceId) return "sas-missing-device";
	return undefined;
}

export function conflict(requests: readonly Pick<VerificationRequest, "pending" | "transactionId">[], transaction?: string) {
	const pending = requests.filter(r => r.pending);
	return transaction === undefined ? pending.length !== 0 : pending.length !== 1 || pending[0]?.transactionId !== transaction;
}
