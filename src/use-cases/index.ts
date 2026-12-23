// Plugs the real repositories and gateways into the use cases. Controllers import from here.
import { config } from "../config";
import { coreBanking } from "../gateways/core-banking";
import { mediaServer } from "../gateways/media-server";
import { recordingPurgeStorage, recordingStorage } from "../gateways/recording-storage";
import { wondrTokenVerifier } from "../gateways/wondr-auth";
import {
  callRecordingRepository,
  callSessionRepository,
  customerRepository,
  dashboardRepository,
  performanceRepository,
  recordingConsentRepository,
  staffRefreshTokenRepository,
  staffRepository,
  ticketRepository,
  transaction,
} from "../repositories";
import { makeAgentPresence } from "../shared/agent-presence";
import { makeEventBus } from "../shared/event-bus";
import { makeIceServers } from "../shared/ice-servers";
import { bcryptPasswordHasher } from "../shared/password";
import { makeTokenService } from "../shared/tokens";
import type { AppEvent } from "./app-events";
import { makeAuthUseCases } from "./auth.use-cases";
import { makeCallUseCases } from "./call.use-cases";
import { deriveConsentNonceKey, makeConsentUseCases } from "./consent.use-cases";
import { makeCustomerUseCases } from "./customer.use-cases";
import { makeDashboardUseCases } from "./dashboard.use-cases";
import { makePerformanceUseCases } from "./performance.use-cases";
import { makeRealtimeUseCases } from "./realtime.use-cases";
import { makeRecordingUseCases } from "./recording.use-cases";
import { makeStaffUseCases } from "./staff.use-cases";
import { makeTicketUseCases } from "./ticket.use-cases";

const clock = () => new Date();

/** What happened, announced after commit: signaling, the supervisor dashboard and media cleanup subscribe to it. */
export const appEvents = makeEventBus<AppEvent>();

/** Which agents have a browser connected (fed by signaling). */
export const agentPresence = makeAgentPresence({ graceMs: config.agents.offlineGraceMs, clock });

export const customerUseCases = makeCustomerUseCases({
  customerRepository,
  callSessionRepository,
  transaction,
  clock,
});

export const callUseCases = makeCallUseCases({
  callSessionRepository,
  customerRepository,
  staffRepository,
  coreBanking,
  mediaServer,
  upsertCustomer: customerUseCases.upsertCustomer,
  transaction,
  clock,
  bus: appEvents,
  presence: agentPresence,
  ringTimeoutMs: config.calls.ringTimeoutMs,
  missedEmergencyMs: config.calls.missedEmergencyMs,
  missedStandardMs: config.calls.missedStandardMs,
  rejectCooldownMs: config.calls.rejectCooldownMs,
  holdRemindMs: config.calls.holdRemindMs,
});


export const staffUseCases = makeStaffUseCases({
  staffRepository,
  staffRefreshTokenRepository,
  passwordHasher: bcryptPasswordHasher,
  transaction,
  clock,
  bus: appEvents,
  presence: agentPresence,
  wrapUpMs: config.agents.wrapUpMs,
  onAgentAvailable: () => callUseCases.dispatchNextCall(),
});

/** Signs and verifies our own tokens (staff, guest, call, recording). Signaling uses it for call tokens. */
export const tokenService = makeTokenService(config.tokens);

/** Consent-gated call recording (Phase 2). With RECORDING_ENABLED=false nothing is armed; retention still runs when S3 is set. */
export const recordingUseCases = makeRecordingUseCases({
  callSessionRepository,
  callRecordingRepository,
  recordingConsentRepository,
  mediaServer,
  storage: recordingStorage,
  purgeStorage: recordingPurgeStorage,
  tokens: tokenService,
  transaction,
  clock,
  bus: appEvents,
  enabled: config.recording.enabled,
  retentionDays: config.recording.retentionDays,
  maxBytes: config.recording.maxBytes,
});

export const consentUseCases = makeConsentUseCases({
  callSessionRepository,
  recordingConsentRepository,
  transaction,
  clock,
  bus: appEvents,
  // Derived with a purpose of its own: never the same key material as the JWT key.
  nonceKey: deriveConsentNonceKey(config.tokens.secret),
  onConsentGiven: (callUuid) => recordingUseCases.armRecording({ callUuid }),
});

export const authUseCases = makeAuthUseCases({
  staffRepository,
  staffRefreshTokenRepository,
  passwordHasher: bcryptPasswordHasher,
  tokens: tokenService,
  wondrTokenVerifier,
  transaction,
  clock,
  refreshTokenPurgeGraceMs: config.tokens.staffRefreshPurgeGraceMs,
});

export const realtimeUseCases = makeRealtimeUseCases({
  callUseCases,
  callSessionRepository,
  transaction,
  tokens: tokenService,
  iceServers: makeIceServers({ secret: config.turn.secret, urls: config.turn.urls, ttlSec: config.turn.ttlSec, clock }),
  mediaServer,
  clock,
  reconnectGraceMs: config.calls.reconnectGraceMs,
  ringTimeoutMs: config.calls.ringTimeoutMs,
  // The SFU lost the room (restart, worker death) and it was just recreated: re-arm a consented recording.
  onRoomCreated: (callUuid) => recordingUseCases.armRecording({ callUuid }),
});

export const ticketUseCases = makeTicketUseCases({
  ticketRepository,
  callSessionRepository,
  customerRepository,
  staffRepository,
  transaction,
  clock,
  bus: appEvents,
  getCallerCall: callUseCases.getCallerCall,
  waitingExpiryMs: config.tickets.waitingExpiryMs,
});

export const performanceUseCases = makePerformanceUseCases({ performanceRepository, clock });

export const dashboardUseCases = makeDashboardUseCases({
  dashboardRepository,
  bus: appEvents,
  getStaff: staffUseCases.getStaff,
  clock,
});
