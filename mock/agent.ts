// Full Agents & Staff Workspace (AGENT, SUPERVISOR, ADMIN) for wondr Care (Phase 1 + Phase 1.5).
// Talks directly to the real backend REST API, Socket.IO signaling (/ws/signaling), mediasoup SFU, and SSE wallboard.
import { io, type Socket } from "socket.io-client";
import {
  apiFetch,
  byId,
  escapeHtml,
  fmtDate,
  fmtDateTime,
  fmtDuration,
  fmtTime,
  MicrophoneError,
  VoiceEngine,
  type MicState,
  type RealtimeSession,
  type VoiceStats,
} from "./shared/api";
import { makeLocationMap, type CallerLocationEvent } from "./location-map";
import { isFreshTransaction, verificationStep, type VerificationStep } from "./verification-steps";

// =============================================================================
// Backend DTO types (mirrors src/controllers/*.dto.ts JSON shapes)
// =============================================================================

type StaffRole = "AGENT" | "SUPERVISOR" | "ADMIN";
type AgentAvailability = "OFFLINE" | "AVAILABLE" | "BUSY" | "WRAP_UP" | "AWAY";
type ManualAgentAvailability = "OFFLINE" | "AVAILABLE" | "AWAY";
type CallReason = "GENERAL" | "LOGIN_ISSUE" | "BLOCK_CARD" | "FRAUD_REPORT" | "FAILED_TRANSACTION";
type CallStatus = "QUEUED" | "RINGING" | "ONGOING" | "ENDED" | "MISSED" | "CANCELLED" | "FAILED";
type CallerType = "AUTHENTICATED" | "GUEST";
type VerificationStatus = "LOGGED_IN" | "UNVERIFIED" | "VERIFIED" | "FAILED";
type ConsentDecision = "GIVEN" | "DECLINED";
type CardBlockReason = "LOST" | "STOLEN" | "FRAUD" | "OTHER";
type TicketStatus = "CREATED" | "IN_PROGRESS" | "WAITING_CUSTOMER" | "COMPLETED" | "CANCELLED";
type TicketCategory = "LOGIN_ISSUE" | "CARD_REPLACEMENT" | "FRAUD_INVESTIGATION" | "TRANSACTION_DISPUTE" | "GENERAL";
type TicketPriority = "LOW" | "MEDIUM" | "HIGH" | "URGENT";

type PageDto<T> = {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
};

type StaffDto = {
  id: number;
  fullName: string;
  email: string;
  role: StaffRole;
  isActive: boolean;
  lastLoginAt: string | null;
  agent: { employeeCode: string; availability: AgentAvailability; statusChangedAt: string } | null;
};

type StaffSessionDto = {
  token: string;
  tokenType: "Bearer";
  expiresAt: string;
  refreshToken: string;
  refreshExpiresAt: string;
  staff: StaffDto;
};

type CallContextDto = {
  txRef?: string;
  txType?: string;
  txStatus?: string;
  cardLast4?: string;
};

type CallCustomerDto = {
  id: number;
  cif: string;
  fullName: string;
  phone: string | null;
  hasWondrAccount: boolean;
};

type CallDto = {
  uuid: string;
  callerType: CallerType;
  customerId: number | null;
  customer: CallCustomerDto | null;
  deviceId: string;
  guestName: string | null;
  guestPhone: string | null;
  callReason: CallReason;
  verificationStatus: VerificationStatus;
  failedVerifications: number;
  transactionCheckPassed: boolean;
  verifiedBy: number | null;
  verifiedAt: string | null;
  agentId: number | null;
  status: CallStatus;
  queuedAt: string;
  answeredAt: string | null;
  endedAt: string | null;
  durationSec: number | null;
  endedBy: "CALLER" | "AGENT" | "SYSTEM" | null;
  agentNotes: string | null;
  candidateType: "DIRECT" | "RELAY" | null;
  onHoldSince: string | null;
};

type AnswerCallDto = CallDto & { session: RealtimeSession };
type CreateSessionDto = { call: CallDto; session: RealtimeSession };

type IncomingCallDto = {
  call: CallDto;
  context: CallContextDto;
  priority: boolean;
  customer: { cif: string; fullName: string; phone: string | null } | null;
  ringExpiresAt: string;
};

type CallEventDto = {
  type: string;
  actorType: "SYSTEM" | "CALLER" | "AGENT" | "SUPERVISOR" | "ADMIN";
  actorId: number | null;
  detail: string | null;
  occurredAt: string;
};

type TransactionDto = {
  occurredAt: string;
  amount: number;
  direction: "DEBIT" | "CREDIT";
  type: string;
  counterparty: string | null;
};
type TransactionCheckDto = { match: boolean; verificationStatus: VerificationStatus; attemptsLeft: number; transactions: TransactionDto[] | null };
type TransactionDecisionDto = { transactionCheckPassed: boolean; verificationStatus: VerificationStatus; attemptsLeft: number };

type VerificationDto = {
  match: boolean;
  verificationStatus: VerificationStatus;
  attemptsLeft: number;
  customer: {
    id: number;
    cif: string;
    fullName: string;
    phone: string | null;
    hasWondrAccount: boolean;
  } | null;
};

type CardDto = {
  id: number;
  cardType: string;
  maskedNumber: string;
  status: string;
  maskedAccountNumber: string;
};

type CardBlockedDto = {
  cardId: number;
  blockRef: string;
  blockedAt: string;
};

type StaffTicketDto = {
  ticketNumber: string;
  subject: string;
  category: TicketCategory;
  priority: TicketPriority;
  status: TicketStatus;
  callUuid: string | null;
  customer: { cif: string; fullName: string } | null;
  contactPhone: string | null;
  createdBy: number | null;
  assignedTo: { id: number; fullName: string } | null;
  resolutionNotes: string | null;
  slaDueAt: string;
  overdue: boolean;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

type StaffTicketEventDto = {
  type: string;
  fromStatus: TicketStatus | null;
  toStatus: TicketStatus | null;
  actorType: "SYSTEM" | "CALLER" | "AGENT" | "SUPERVISOR" | "ADMIN";
  actorId: number | null;
  actorName: string | null;
  isPublic: boolean;
  message: string | null;
  occurredAt: string;
};

type StaffTicketDetailDto = StaffTicketDto & {
  description: string;
  events: StaffTicketEventDto[];
};

type DashboardSnapshotDto = {
  queue: {
    emergency: number;
    standard: number;
    averageWaitSec: number;
    longestWaitSec: number;
    emergencySlaBreached: boolean;
    calls: {
      uuid: string;
      position: number;
      callReason: CallReason;
      priority: "EMERGENCY" | "STANDARD";
      callerType: CallerType;
      waitSec: number;
      status: "QUEUED";
    }[];
  };
  activeCalls: number;
  onHold: number;
  today: {
    total: number;
    ended: number;
    missed: number;
    cancelled: number;
    failed: number;
    abandonedRatePct: number;
    averageHandleSec: number | null;
    averageAnswerSec: { emergency: number | null; standard: number | null };
  };
  agents: {
    counts: Record<AgentAvailability, number>;
    roster: {
      id: number;
      fullName: string;
      employeeCode: string;
      availability: AgentAvailability;
      statusChangedAt: string;
      currentCallUuid: string | null;
      onHoldSince: string | null;
    }[];
  };
  tickets: { open: number; overdue: number; unassigned: number };
  generatedAt: string;
};

type DashboardAlertDto = {
  kind: "VERIFICATION_FAILED" | "FRAUD_REPORTED";
  callUuid: string;
  agentId: number | null;
  at: string;
};

type CallbackDto = {
  uuid: string;
  status: "MISSED" | "FAILED";
  callReason: CallReason;
  callerName: string | null;
  callbackPhone: string | null;
  cif: string | null;
  endedAt: string;
  ticketNumber: string | null;
};

/** `recording_state` signaling event: drives the REC badge (the SFU is really recording, not just consent). */
type RecordingStateEvent = { active: true; startedAt: string } | { active: false };

/** `hold_state` signaling event: drives the agent's Hold button and "On hold mm:ss" badge. */
type HoldStateEvent = { onHold: true; since: string } | { onHold: false };

/** GET /api/recordings item (src/controllers/recording.dto.ts RecordingResponse). */
type RecordingDto = {
  callUuid: string;
  agentId: number | null;
  agentName: string | null;
  callReason: CallReason;
  verificationStatus: VerificationStatus;
  consentTextVersion: string;
  mimeType: string;
  sizeBytes: number;
  durationSec: number;
  startedAt: string;
  stoppedAt: string;
  retainUntil: string;
  purgedAt: string | null;
};

/** GET /api/calls/:uuid/recording */
type RecordingDetailDto = {
  recording: RecordingDto;
  consent: { textVersion: string; textHash: string; decidedAt: string };
  timeline: { type: string; actorType: string; offsetSec: number; detail: string | null }[];
};

/** GET /api/calls/:uuid/recording/access item */
type RecordingAccessDto = {
  action: "ISSUED" | "STREAMED";
  staffId: number;
  staffName: string;
  clientIp: string | null;
  userAgent: string | null;
  createdAt: string;
};

type TabId = "softphone" | "tickets" | "wallboard" | "directory" | "recordings";

// =============================================================================
// Application State
// =============================================================================

const state = {
  token: null as string | null,
  refreshToken: null as string | null,
  refreshExpiresAt: null as string | null,
  refreshInFlight: null as Promise<boolean> | null,
  staff: null as StaffDto | null,
  activeTab: "softphone" as TabId,
  agentSocket: null as Socket | null,
  incoming: null as IncomingCallDto | null,
  incomingTimer: null as ReturnType<typeof setInterval> | null,

  activeCall: null as CallDto | null,
  activeCustomer: null as { cif: string; fullName: string; phone: string | null } | null,
  activeContext: {} as CallContextDto,
  activeConsent: null as ConsentDecision | null,
  /** Last `recording_state` of the active call (REC badge). */
  activeRecording: { active: false } as RecordingStateEvent,
  /** Last `hold_state` of the active call. */
  activeHold: { onHold: false } as HoldStateEvent,
  holdBusy: false,
  holdTimer: null as ReturnType<typeof setInterval> | null,
  activeCards: [] as CardDto[],
  /** A transaction lookup or decision is on its way. */
  transactionBusy: false,
  /** The call the verification panel was last drawn for; another call starts it empty. */
  verificationCallUuid: null as string | null,
  /** The caller's recent transactions while the agent decides. In memory only, never logged. */
  transactions: null as TransactionDto[] | null,
  callElapsedTimer: null as ReturnType<typeof setInterval> | null,

  selectedTicketNo: null as string | null,
  selectedTicket: null as StaffTicketDetailDto | null,

  sseAbort: null as AbortController | null,
  sseConnected: false,
  latestSnapshot: null as DashboardSnapshotDto | null,
  alerts: [] as DashboardAlertDto[],

  recordingsPage: 1,
  selectedRecordingUuid: null as string | null,

  logCount: 0,
  logOpen: false,
  /** Logs out when the staff token expires. */
  sessionExpiryTimer: null as ReturnType<typeof setTimeout> | null,
};

// =============================================================================
// Helpers & Formatting
// =============================================================================

function defaultBackendOrigin(): string {
  return typeof location !== "undefined" && location.origin && location.origin !== "null" ? location.origin : "http://localhost:3000";
}

function backendUrl(): string {
  const loggedIn = state.token !== null;
  const input = byId<HTMLInputElement>(loggedIn ? "hdrBackendUrl" : "loginBackendUrl");
  return input.value.trim().replace(/\/+$/, "") || defaultBackendOrigin();
}

function icePolicy(): RTCIceTransportPolicy {
  const loggedIn = state.token !== null;
  const sel = byId<HTMLSelectElement>(loggedIn ? "hdrIcePolicy" : "loginIcePolicy");
  return sel.value === "relay" ? "relay" : "all";
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isFinalCallStatus(status: CallStatus): boolean {
  return status === "ENDED" || status === "MISSED" || status === "CANCELLED" || status === "FAILED";
}

function isPriorityCallReason(reason: CallReason): boolean {
  return reason === "BLOCK_CARD" || reason === "FRAUD_REPORT" || reason === "FAILED_TRANSACTION";
}

function categoryForCallReason(reason: CallReason): TicketCategory {
  switch (reason) {
    case "LOGIN_ISSUE":
      return "LOGIN_ISSUE";
    case "BLOCK_CARD":
      return "CARD_REPLACEMENT";
    case "FRAUD_REPORT":
      return "FRAUD_INVESTIGATION";
    case "FAILED_TRANSACTION":
      return "TRANSACTION_DISPUTE";
    case "GENERAL":
      return "GENERAL";
  }
}

function defaultPriorityForCategory(cat: TicketCategory): TicketPriority {
  return cat === "FRAUD_INVESTIGATION" || cat === "CARD_REPLACEMENT" ? "HIGH" : "MEDIUM";
}

function parseContextDetail(detail: string | null): CallContextDto {
  const out: CallContextDto = {};
  if (!detail) return out;
  for (const part of detail.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const k = part.slice(0, idx);
    const v = part.slice(idx + 1);
    if (k === "txRef") out.txRef = v;
    else if (k === "type") out.txType = v;
    else if (k === "status") out.txStatus = v;
    else if (k === "cardLast4") out.cardLast4 = v;
  }
  return out;
}

function hasContext(ctx: CallContextDto): boolean {
  return Boolean(ctx.txRef || ctx.txType || ctx.txStatus || ctx.cardLast4);
}

function badgeClassForCallStatus(status: CallStatus): string {
  switch (status) {
    case "ONGOING":
      return "badge badge-green";
    case "RINGING":
      return "badge badge-amber badge-pulse";
    case "QUEUED":
      return "badge badge-blue";
    case "FAILED":
    case "MISSED":
      return "badge badge-red";
    default:
      return "badge";
  }
}

function badgeClassForAvail(avail: AgentAvailability): string {
  switch (avail) {
    case "AVAILABLE":
      return "badge badge-green";
    case "BUSY":
      return "badge badge-blue";
    case "WRAP_UP":
      return "badge badge-amber";
    case "AWAY":
      return "badge badge-amber";
    case "OFFLINE":
      return "badge";
  }
}

function badgeClassForTicketStatus(status: TicketStatus): string {
  switch (status) {
    case "CREATED":
      return "badge badge-blue";
    case "IN_PROGRESS":
      return "badge badge-teal";
    case "WAITING_CUSTOMER":
      return "badge badge-amber";
    case "COMPLETED":
      return "badge badge-green";
    case "CANCELLED":
      return "badge badge-red";
  }
}

function badgeClassForPriority(priority: TicketPriority): string {
  switch (priority) {
    case "URGENT":
      return "badge badge-red";
    case "HIGH":
      return "badge badge-amber";
    case "MEDIUM":
      return "badge badge-blue";
    case "LOW":
      return "badge";
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

// =============================================================================
// Toast & Live Event Log
// =============================================================================

function showToast(message: string, variant: "info" | "warn" | "danger" = "info"): void {
  const stack = byId("toastStack");
  const div = document.createElement("div");
  div.className = `toast${variant === "danger" ? " toast-danger" : variant === "warn" ? " toast-warn" : ""}`;
  div.textContent = message;
  stack.appendChild(div);
  setTimeout(() => {
    div.remove();
  }, 5000);
}

function addLog(message: string, detail?: unknown): void {
  const box = byId<HTMLPreElement>("eventLogBox");
  const stamp = new Date().toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const extra = detail !== undefined ? ` ${JSON.stringify(detail)}` : "";
  const line = `[${stamp}] ${message}${extra}\n`;
  box.textContent = line + (box.textContent ?? "").slice(0, 24000);
  state.logCount += 1;
  byId("logCountBadge").textContent = String(state.logCount);
}

// =============================================================================
// Authenticated REST Helper
// =============================================================================

type ApiEnvelope<T> = { success: true; data: T; server_time: string };

async function staffApi<T>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  if (!state.token) throw new Error("Not authenticated");
  const token = state.token;
  try {
    const env = await apiFetch<ApiEnvelope<T>>(`${backendUrl()}${path}`, {
      method: opts.method ?? "GET",
      token,
      body: opts.body,
    });
    return env.data;
  } catch (err) {
    // 401 = the access token expired or the account was deactivated. Try rotating the refresh token once before logging out.
    if ((err as { status?: number }).status === 401 && state.token === token) {
      if (state.refreshToken && (await refreshStaffSession())) {
        const retried = await apiFetch<ApiEnvelope<T>>(`${backendUrl()}${path}`, {
          method: opts.method ?? "GET",
          token: state.token!,
          body: opts.body,
        });
        return retried.data;
      }
      handleLogout("Session expired, please sign in again");
    }
    throw err;
  }
}

// =============================================================================
// Voice Engine (WebRTC + mediasoup-client)
// =============================================================================

/** Last mic state from the voice engine (drives the Mute / Enable Mic button). */
let micStateNow: MicState = "IDLE";

const voice = new VoiceEngine({
  onLog: (msg, detail) => addLog(`[Voice] ${msg}`, detail),
  onLevels: (localPct, remotePct) => {
    byId("localMeter").style.width = `${localPct}%`;
    byId("localMeterPct").textContent = `${localPct}%`;
    byId("remoteMeter").style.width = `${remotePct}%`;
    byId("remoteMeterPct").textContent = `${remotePct}%`;
  },
  onMediaState: (mediaState) => {
    const pill = byId("hdrWebrtcPill");
    if (mediaState === "IDLE") {
      pill.className = "badge";
      pill.textContent = "WebRTC: Idle";
    } else if (mediaState === "CONNECTING") {
      pill.className = "badge badge-amber";
      pill.textContent = "WebRTC: Connecting...";
    } else if (mediaState === "RECONNECTING") {
      pill.className = "badge badge-red badge-pulse";
      pill.textContent = "WebRTC: Reconnecting...";
    } else {
      pill.className = "badge badge-green";
      pill.textContent = "WebRTC: Connected";
    }
  },
  onMicState: (micState) => {
    micStateNow = micState;
    updateMuteButtonUi();
  },
  onStats: (stats: VoiceStats) => {
    const pill = byId("hdrWebrtcPill");
    if (stats.candidateType === "RELAY") {
      pill.className = "badge badge-amber";
      pill.textContent = `WebRTC: TURN Relay${stats.relayProtocol ? ` (${stats.relayProtocol})` : ""}`;
    } else {
      pill.className = "badge badge-green";
      pill.textContent = `WebRTC: Direct (${stats.rawLocalType})`;
    }
    byId("statCandidate").textContent = `${stats.candidateType} (${stats.rawLocalType})`;
    byId("statRelayRtt").textContent = `${stats.relayProtocol ?? "direct"} · ${stats.rttMs !== null ? `${stats.rttMs} ms` : "—"}`;
    byId("statStates").textContent = `${stats.sendState} / ${stats.recvState}`;
    byId("statOut").textContent = `${stats.outPackets} pkt / ${formatBytes(stats.outBytes)}`;
    byId("statIn").textContent = `${stats.inPackets} pkt / ${formatBytes(stats.inBytes)}`;
    byId("statPolicy").textContent = icePolicy();
  },
});

/** The caller's Button-1 decision (`consent_recorded`). Consent alone does not mean the SFU is recording. */
function updateConsentBadge(decision: ConsentDecision | null): void {
  state.activeConsent = decision;
  const callBadge = byId("callConsentBadge");

  if (decision === "GIVEN") {
    callBadge.className = "badge badge-green";
    callBadge.textContent = "Consent: GIVEN";
  } else if (decision === "DECLINED") {
    callBadge.className = "badge badge-amber";
    callBadge.textContent = "Consent: DECLINED";
  } else {
    callBadge.className = "badge";
    callBadge.textContent = "Consent: Pending";
  }
  renderRecBadge();
}

// =============================================================================
// Caller location (`caller_location`). Coordinates go to the map only, never to the log.
// =============================================================================

const locationMap = makeLocationMap(byId("callerLocationMap"));
/** Call whose position is on the map. */
let locationCallUuid: string | null = null;

function showCallerLocation(callUuid: string, location: CallerLocationEvent): void {
  const call = state.activeCall;
  if (call?.uuid !== callUuid || isFinalCallStatus(call.status)) return;
  locationCallUuid = callUuid;
  const accuracy = location.accuracy === null ? "unknown" : `± ${Math.round(location.accuracy)} m`;
  byId("callerLocationMeta").textContent = `Accuracy ${accuracy} · shared ${fmtTime(location.sharedAt)}`;
  byId("callerLocationCard").classList.remove("hidden");
  locationMap.show(location);
}

function clearCallerLocation(): void {
  locationCallUuid = null;
  byId("callerLocationCard").classList.add("hidden");
  locationMap.clear();
}

/** The REC badge follows `recording_state` only: lit after RECORDING_STARTED, off after RECORDING_STOPPED. */
function updateRecBadge(rec: RecordingStateEvent): void {
  state.activeRecording = rec;
  renderRecBadge();
}

function renderRecBadge(): void {
  const hdrBadge = byId("hdrRecBadge");
  const hdrText = byId("hdrRecText");
  const rec = state.activeRecording;
  hdrBadge.classList.toggle("active", rec.active);
  if (rec.active) {
    hdrText.textContent = `REC · since ${fmtTime(rec.startedAt)}`;
    hdrBadge.title = `Recording since ${rec.startedAt} (recording_state)`;
  } else {
    // Not recording. With consent GIVEN the backend arms the SFU and sends active=true once it records
    // (never when RECORDING_ENABLED=false), so the badge stays off until then.
    hdrText.textContent = state.activeConsent === "DECLINED" ? "REC DECLINED" : "REC OFF";
    hdrBadge.title = "Not recording (recording_state active=false)";
  }
}

/** Clears recording and hold badges (new call, logout, call cleared). */
function resetRecordingUi(): void {
  state.activeRecording = { active: false };
  updateHoldState({ onHold: false });
  updateConsentBadge(null);
}

function stopHoldTimer(): void {
  if (state.holdTimer) {
    clearInterval(state.holdTimer);
    state.holdTimer = null;
  }
}

function updateHoldState(hold: HoldStateEvent): void {
  state.activeHold = hold;
  renderHoldUi();
}

function renderHoldUi(): void {
  const badge = byId("callHoldBadge");
  const btn = byId<HTMLButtonElement>("holdBtn");
  const ongoing = state.activeCall?.status === "ONGOING";
  const held = ongoing && state.activeHold.onHold;

  btn.disabled = !ongoing || state.holdBusy;
  btn.textContent = state.holdBusy ? "…" : held ? "▶ Resume" : "⏸ Hold";
  btn.className = held ? "btn btn-orange btn-sm" : "btn btn-secondary btn-sm";

  stopHoldTimer();
  if (!held || !state.activeHold.onHold) {
    badge.classList.add("hidden");
    return;
  }
  const sinceMs = Date.parse(state.activeHold.since);
  const tick = () => {
    const sec = Number.isNaN(sinceMs) ? 0 : Math.max(0, Math.floor((Date.now() - sinceMs) / 1000));
    badge.textContent = `On hold ${fmtDuration(sec)}`;
  };
  badge.classList.remove("hidden");
  tick();
  state.holdTimer = setInterval(tick, 1000);
}

async function handleToggleHold(): Promise<void> {
  const call = state.activeCall;
  if (!call || call.status !== "ONGOING" || state.holdBusy) return;
  const action = state.activeHold.onHold ? "resume" : "hold";
  state.holdBusy = true;
  renderHoldUi();
  try {
    const updated = await staffApi<CallDto>(`/api/calls/${encodeURIComponent(call.uuid)}/${action}`, { method: "POST" });

    addLog(`POST /api/calls/${call.uuid}/${action}`, { onHoldSince: updated.onHoldSince });
    applyCallStateUpdate(updated);
  } catch (err) {
    showToast(`Failed to ${action} call: ${errorMessage(err)}`, "danger");
  } finally {
    state.holdBusy = false;
    renderHoldUi();
  }
}

// =============================================================================
// Login, Logout & Role Workspace Setup
// =============================================================================

// The staff session survives a page reload until Logout or the token's expiresAt (mock only: a real console
// would keep the token in an httpOnly cookie, not in localStorage where any injected script can read it).
const STAFF_SESSION_KEY = "wondr_mock_staff_session";
type SavedStaffSession = {
  token: string;
  expiresAt: string;
  refreshToken: string;
  refreshExpiresAt: string;
  backendUrl: string;
  icePolicy: string;
};

function saveStaffSession(session: SavedStaffSession): void {
  try {
    localStorage.setItem(STAFF_SESSION_KEY, JSON.stringify(session));
  } catch {
    // storage blocked: the session just won't survive a reload
  }
}

function clearStaffSession(): void {
  try {
    localStorage.removeItem(STAFF_SESSION_KEY);
  } catch {
    // ignore
  }
}

/** The saved session, or null when there is none, it is malformed, or both tokens have expired. */
function loadStaffSession(): SavedStaffSession | null {
  try {
    const raw = localStorage.getItem(STAFF_SESSION_KEY);
    if (!raw) return null;
    const saved = JSON.parse(raw) as Partial<SavedStaffSession>;
    const expiresMs = typeof saved.expiresAt === "string" ? Date.parse(saved.expiresAt) : NaN;
    const refreshExpiresMs = typeof saved.refreshExpiresAt === "string" ? Date.parse(saved.refreshExpiresAt) : NaN;
    const hasValidRefresh = typeof saved.refreshToken === "string" && Number.isFinite(refreshExpiresMs) && refreshExpiresMs > Date.now();
    const hasValidAccess = typeof saved.token === "string" && Number.isFinite(expiresMs) && expiresMs > Date.now();
    if (typeof saved.token !== "string" || (!hasValidAccess && !hasValidRefresh)) {
      clearStaffSession();
      return null;
    }
    return {
      token: saved.token,
      expiresAt: saved.expiresAt ?? new Date(0).toISOString(),
      refreshToken: typeof saved.refreshToken === "string" ? saved.refreshToken : "",
      refreshExpiresAt: typeof saved.refreshExpiresAt === "string" ? saved.refreshExpiresAt : new Date(0).toISOString(),
      backendUrl: typeof saved.backendUrl === "string" ? saved.backendUrl : "",
      icePolicy: saved.icePolicy === "relay" ? "relay" : "all",
    };
  } catch {
    clearStaffSession();
    return null;
  }
}

function isAuthFailure(err: unknown): boolean {
  const status = (err as { status?: number } | null)?.status;
  return status === 401 || status === 403;
}

const REFRESH_LEAD_MS = 60_000;

function scheduleSessionRefresh(expiresAt: string): void {
  if (state.sessionExpiryTimer) clearTimeout(state.sessionExpiryTimer);
  const untilExpiryMs = Date.parse(expiresAt) - Date.now();
  const delayMs = Math.min(Math.max(0, untilExpiryMs - REFRESH_LEAD_MS), 2_147_000_000);
  state.sessionExpiryTimer = setTimeout(() => {
    void (async () => {
      if (!(await refreshStaffSession())) {
        handleLogout("Session expired, please sign in again");
      }
    })();
  }, delayMs);
}

/** Single-flight rotation via POST /api/auth/staff/refresh. Updates live socket auth and localStorage. */
async function refreshStaffSession(explicitOrigin?: string): Promise<boolean> {
  if (state.refreshInFlight) return state.refreshInFlight;
  const rt = state.refreshToken;
  if (!rt) return false;

  const run = (async () => {
    try {
      const origin = explicitOrigin ?? backendUrl();
      const env = await apiFetch<ApiEnvelope<StaffSessionDto>>(`${origin}/api/auth/staff/refresh`, {
        method: "POST",
        body: { refreshToken: rt },
      });
      const res = env.data;
      state.token = res.token;
      state.refreshToken = res.refreshToken;
      state.refreshExpiresAt = res.refreshExpiresAt;
      state.staff = res.staff;
      if (state.agentSocket) {
        state.agentSocket.auth = { token: res.token };
      }
      const rawUrl = byId<HTMLInputElement>(state.token ? "hdrBackendUrl" : "loginBackendUrl").value.trim().replace(/\/+$/, "");
      saveStaffSession({
        token: res.token,
        expiresAt: res.expiresAt,
        refreshToken: res.refreshToken,
        refreshExpiresAt: res.refreshExpiresAt,
        backendUrl: rawUrl,
        icePolicy: icePolicy(),
      });
      scheduleSessionRefresh(res.expiresAt);
      addLog("Staff session token rotated", { expiresAt: res.expiresAt, refreshExpiresAt: res.refreshExpiresAt });
      return true;
    } catch {
      return false;
    } finally {
      state.refreshInFlight = null;
    }
  })();

  state.refreshInFlight = run;
  return run;
}

/** Shows the workspace for a signed-in staff member (fresh login or a session restored after a reload). */
function enterWorkspace(session: SavedStaffSession, staff: StaffDto, restored: boolean): void {
  state.token = session.token;
  state.refreshToken = session.refreshToken || null;
  state.refreshExpiresAt = session.refreshExpiresAt || null;
  state.staff = staff;

  // Sync header config inputs with login form values
  byId<HTMLInputElement>("hdrBackendUrl").value = session.backendUrl;
  byId<HTMLSelectElement>("hdrIcePolicy").value = session.icePolicy;
  byId("statPolicy").textContent = session.icePolicy;

  byId("loginView").classList.add("hidden");
  byId("workspaceView").classList.remove("hidden");

  scheduleSessionRefresh(session.expiresAt);

  renderHeaderForStaff(staff);
  const verb = restored ? "Session restored" : "Signed in";
  addLog(`${verb}: ${staff.fullName} (${staff.role})`, { id: staff.id, email: staff.email, expiresAt: session.expiresAt });
  showToast(`${verb} as ${staff.fullName} (${staff.role})`);

  if (staff.role === "AGENT") {
    connectAgentSocket();
    switchTab("softphone");
    void recoverOngoingAgentCall();
  } else {
    switchTab("wallboard");
    void fetchDashboardSnapshot();
    void fetchCallbacks();
  }
}

/** On page load: re-enter the workspace with the saved token (rotating first if the short-lived access JWT expired). */
async function restoreStaffSession(): Promise<void> {
  const saved = loadStaffSession();
  if (!saved) return;
  byId<HTMLInputElement>("loginBackendUrl").value = saved.backendUrl;
  byId<HTMLSelectElement>("loginIcePolicy").value = saved.icePolicy;
  const origin = saved.backendUrl || defaultBackendOrigin();
  const errBox = byId("loginError");
  try {
    let active = saved;
    if (Date.parse(saved.expiresAt) <= Date.now() + 5_000 && saved.refreshToken) {
      const refreshed = await apiFetch<ApiEnvelope<StaffSessionDto>>(`${origin}/api/auth/staff/refresh`, {
        method: "POST",
        body: { refreshToken: saved.refreshToken },
      });
      active = {
        ...saved,
        token: refreshed.data.token,
        expiresAt: refreshed.data.expiresAt,
        refreshToken: refreshed.data.refreshToken,
        refreshExpiresAt: refreshed.data.refreshExpiresAt,
      };
      saveStaffSession(active);
      enterWorkspace(active, refreshed.data.staff, true);
      return;
    }
    const env = await apiFetch<ApiEnvelope<StaffDto>>(`${origin}/api/auth/staff/me`, {
      token: active.token,
    });
    enterWorkspace(active, env.data, true);
  } catch (err) {
    if (isAuthFailure(err) && saved.refreshToken && Date.parse(saved.expiresAt) > Date.now() + 5_000) {
      try {
        const refreshed = await apiFetch<ApiEnvelope<StaffSessionDto>>(`${origin}/api/auth/staff/refresh`, {
          method: "POST",
          body: { refreshToken: saved.refreshToken },
        });
        const nextSession: SavedStaffSession = {
          ...saved,
          token: refreshed.data.token,
          expiresAt: refreshed.data.expiresAt,
          refreshToken: refreshed.data.refreshToken,
          refreshExpiresAt: refreshed.data.refreshExpiresAt,
        };
        saveStaffSession(nextSession);
        enterWorkspace(nextSession, refreshed.data.staff, true);
        return;
      } catch (refreshErr) {
        err = refreshErr;
      }
    }
    if (isAuthFailure(err)) {
      clearStaffSession();
      errBox.textContent = "Your session has ended, please sign in again.";
    } else {
      errBox.textContent = `Could not restore your session (${errorMessage(err)}). Reload to retry, or sign in.`;
    }
    errBox.classList.remove("hidden");
  }
}

async function handleLogin(ev: Event): Promise<void> {
  ev.preventDefault();
  const errBox = byId("loginError");
  errBox.classList.add("hidden");

  const email = byId<HTMLInputElement>("loginEmail").value.trim();
  const password = byId<HTMLInputElement>("loginPassword").value;
  const rawUrl = byId<HTMLInputElement>("loginBackendUrl").value.trim().replace(/\/+$/, "");
  const url = rawUrl || defaultBackendOrigin();
  const policy = byId<HTMLSelectElement>("loginIcePolicy").value;

  const btn = byId<HTMLButtonElement>("loginSubmitBtn");
  btn.disabled = true;
  btn.textContent = "Signing in...";

  try {
    const env = await apiFetch<ApiEnvelope<StaffSessionDto>>(`${url}/api/auth/staff/login`, {
      method: "POST",
      body: { email, password },
    });
    const res = env.data;
    const session: SavedStaffSession = {
      token: res.token,
      expiresAt: res.expiresAt,
      refreshToken: res.refreshToken,
      refreshExpiresAt: res.refreshExpiresAt,
      backendUrl: rawUrl,
      icePolicy: policy === "relay" ? "relay" : "all",
    };
    saveStaffSession(session);
    enterWorkspace(session, res.staff, false);
  } catch (err) {
    errBox.textContent = errorMessage(err);
    errBox.classList.remove("hidden");
  } finally {
    btn.disabled = false;
    btn.textContent = "Sign In to Workspace";
  }
}

function renderHeaderForStaff(staff: StaffDto): void {
  byId("hdrStaffName").textContent = staff.fullName;
  const roleBadge = byId("hdrRoleBadge");
  roleBadge.textContent = staff.role;
  roleBadge.className =
    staff.role === "ADMIN" ? "badge badge-blue" : staff.role === "SUPERVISOR" ? "badge badge-amber" : "badge badge-teal";

  const empCodeEl = byId("hdrEmpCode");
  if (staff.agent) {
    empCodeEl.textContent = staff.agent.employeeCode;
    empCodeEl.classList.remove("hidden");
  } else {
    empCodeEl.classList.add("hidden");
  }

  const isAgent = staff.role === "AGENT";
  const isSupOrAdmin = staff.role === "SUPERVISOR" || staff.role === "ADMIN";
  const isAdmin = staff.role === "ADMIN";

  byId("hdrAgentSockPill").classList.toggle("hidden", !isAgent);
  byId("hdrWebrtcPill").classList.toggle("hidden", !isAgent);
  byId("hdrRecBadge").classList.toggle("hidden", !isAgent);
  byId("availabilityBar").classList.toggle("hidden", !isAgent);
  byId("softphoneRoleNotice").classList.toggle("hidden", isAgent);
  byId("wallboardRoleNotice").classList.toggle("hidden", isSupOrAdmin);
  byId("ticketsReadOnlyBadge").classList.toggle("hidden", !isAdmin);
  byId("staffDirectorySection").classList.toggle("hidden", !isSupOrAdmin);
  byId("adminCreateStaffCard").classList.toggle("hidden", !isAdmin);
  byId("recordingsRoleNotice").classList.toggle("hidden", isSupOrAdmin);
  // Playback links are SUPERVISOR-only (an ADMIN gets 403 on recording-url): no player for ADMIN.
  byId("recPlayerAdminNotice").classList.toggle("hidden", !isAdmin);

  // Role-based tab visibility (keep clean & clear)
  document.querySelectorAll<HTMLButtonElement>(".nav-tab").forEach((btn) => {
    const tab = btn.dataset.tab as TabId | undefined;
    if (tab === "softphone") btn.classList.toggle("hidden", !isAgent);
    if (tab === "wallboard") btn.classList.toggle("hidden", !isSupOrAdmin);
    if (tab === "recordings") btn.classList.toggle("hidden", !isSupOrAdmin);
  });

  if (staff.agent) {
    renderAvailabilityBar(staff.agent.availability, staff.agent.statusChangedAt);
  }
}

/** Logout button, token expiry, or the backend refusing the token (401/403). */
function handleLogout(reason?: string): void {
  const refreshToRevoke = !reason ? state.refreshToken : null;
  const originForRevoke = refreshToRevoke ? backendUrl() : null;
  clearStaffSession();
  if (state.sessionExpiryTimer) {
    clearTimeout(state.sessionExpiryTimer);
    state.sessionExpiryTimer = null;
  }
  if (refreshToRevoke && originForRevoke) {
    void apiFetch(`${originForRevoke}/api/auth/staff/logout`, {
      method: "POST",
      body: { refreshToken: refreshToRevoke },
    }).catch(() => undefined);
  }
  disconnectSseStream();
  disconnectAgentSocket();
  voice.stopAll();
  stopIncomingModal();
  stopElapsedTimer();

  state.token = null;
  state.refreshToken = null;
  state.refreshExpiresAt = null;
  state.refreshInFlight = null;
  state.staff = null;
  state.activeCall = null;
  state.activeCustomer = null;
  state.activeContext = {};
  state.activeCards = [];
  state.selectedTicketNo = null;
  state.selectedTicket = null;
  state.latestSnapshot = null;
  state.alerts = [];
  state.recordingsPage = 1;
  state.selectedRecordingUuid = null;
  stopRecordingPlayer();

  resetRecordingUi();
  renderActiveCallPanel();

  byId("workspaceView").classList.add("hidden");
  byId("loginView").classList.remove("hidden");
  showToast(reason ?? "Logged out", reason ? "warn" : undefined);
}

function switchTab(tab: TabId): void {
  state.activeTab = tab;
  document.querySelectorAll<HTMLButtonElement>(".nav-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === tab);
  });
  document.querySelectorAll<HTMLElement>(".tab-panel").forEach((panel) => {
    panel.classList.toggle("hidden", panel.id !== `tab-${tab}`);
  });

  if (tab === "tickets") void loadTickets();
  if (tab === "wallboard" && state.staff && state.staff.role !== "AGENT") {
    if (!state.latestSnapshot) void fetchDashboardSnapshot();
    void fetchCallbacks();
  }
  if (tab === "directory") {
    void loadCallsDirectory();
    if (state.staff && state.staff.role !== "AGENT") void loadStaffDirectory();
  }
  if (tab === "recordings" && state.staff && state.staff.role !== "AGENT") void loadRecordings();
}

// =============================================================================
// 5-Status Availability Bar & Agent Presence Socket (/ws/signaling)
// =============================================================================

function renderAvailabilityBar(avail: AgentAvailability, statusChangedAt?: string): void {
  if (state.staff?.agent) {
    state.staff.agent.availability = avail;
    if (statusChangedAt) state.staff.agent.statusChangedAt = statusChangedAt;
  }

  const badge = byId("availCurrentBadge");
  badge.className = badgeClassForAvail(avail);
  badge.textContent = avail;

  byId("availChangedAt").textContent = statusChangedAt ? `since ${fmtTime(statusChangedAt)}` : "";

  const hint = byId("availSystemHint");
  if (avail === "BUSY") {
    hint.textContent = "On call — manual status locked until call ends.";
    hint.classList.remove("hidden");
  } else if (avail === "WRAP_UP") {
    hint.textContent = "Post-call wrap-up buffer — save notes / create ticket, or click Ready Now.";
    hint.classList.remove("hidden");
  } else {
    hint.classList.add("hidden");
  }

  document.querySelectorAll<HTMLButtonElement>("[data-set-avail]").forEach((btn) => {
    const target = btn.dataset.setAvail as ManualAgentAvailability;
    btn.disabled = avail === "BUSY";
    btn.classList.remove("active-AVAILABLE", "active-AWAY", "active-OFFLINE");
    if (avail === target) btn.classList.add(`active-${target}`);
  });

  byId("readyNowBtn").classList.toggle("hidden", avail !== "WRAP_UP");
}

async function setMyAvailability(availability: ManualAgentAvailability): Promise<void> {
  try {
    const updated = await staffApi<StaffDto>("/api/staff/me/availability", {
      method: "PUT",
      body: { availability },
    });
    if (updated.agent) {
      renderAvailabilityBar(updated.agent.availability, updated.agent.statusChangedAt);
    }
    addLog("Availability updated", { availability });
    showToast(`Status changed to ${availability}`);
  } catch (err) {
    showToast(errorMessage(err), "danger");
    addLog("Failed to update availability", { error: errorMessage(err) });
  }
}

function connectAgentSocket(): void {
  disconnectAgentSocket();
  if (!state.token) return;

  const pill = byId("hdrAgentSockPill");
  pill.className = "badge badge-amber";
  pill.textContent = "Agent Socket: Connecting...";

  const sock = io(backendUrl(), {
    path: "/ws/signaling",
    auth: { token: state.token },
    transports: ["websocket"],
  });
  state.agentSocket = sock;

  sock.on("connect", () => {
    pill.className = "badge badge-green";
    pill.textContent = "Agent Socket: Connected";
    addLog("Agent Socket connected", { socketId: sock.id });
  });

  sock.on("disconnect", (reason: string) => {
    pill.className = "badge badge-red";
    pill.textContent = "Agent Socket: Disconnected";
    addLog("Agent Socket disconnected", { reason });
  });

  sock.on("connect_error", (err: Error) => {
    pill.className = "badge badge-red";
    pill.textContent = "Agent Socket: Error";
    addLog("Agent Socket connect_error", { message: err.message });
  });

  sock.on("agent_state", (payload: { availability: AgentAvailability; statusChangedAt: string }) => {
    addLog("Event: agent_state", payload);
    renderAvailabilityBar(payload.availability, payload.statusChangedAt);
  });

  sock.on("incoming_call", (payload: IncomingCallDto) => {
    addLog("Event: incoming_call", { uuid: payload.call.uuid, reason: payload.call.callReason, priority: payload.priority });
    showIncomingModal(payload);
  });

  sock.on("call_state", (call: CallDto) => {
    addLog("Event (Agent Socket): call_state", { uuid: call.uuid, status: call.status, verif: call.verificationStatus });
    // Close ringing modal if the ringing call was cancelled, timed out, or answered elsewhere
    if (state.incoming && state.incoming.call.uuid === call.uuid && call.status !== "RINGING") {
      stopIncomingModal();
      if (call.status !== "ONGOING") {
        showToast(`Ringing call ${call.uuid} moved to ${call.status}`, "warn");
      }
    }
    if (state.activeCall && state.activeCall.uuid === call.uuid) {
      applyCallStateUpdate(call);
    }
  });

  sock.on("hold_reminder", (payload: { callUuid: string; heldSec: number }) => {
    addLog("Event: hold_reminder", payload);
    showToast(`Call ${payload.callUuid} has been on hold for ${fmtDuration(payload.heldSec)}`, "warn");
  });

  sock.on("server_shutdown", (payload: unknown) => {
    addLog("Event: server_shutdown", payload);
    showToast("Backend server is shutting down", "warn");
  });
}

function disconnectAgentSocket(): void {
  if (state.agentSocket) {
    state.agentSocket.disconnect();
    state.agentSocket = null;
  }
}

async function recoverOngoingAgentCall(): Promise<void> {
  if (!state.staff) return;
  try {
    const page = await staffApi<PageDto<CallDto>>("/api/calls?status=ONGOING&pageSize=20");
    const mine = page.items.find((c) => c.agentId === state.staff?.id);
    if (mine) {
      state.activeCall = mine;
      state.activeCustomer = mine.customer;
      state.activeContext = {};
      state.activeCards = [];
      // The REC badge comes back with the recording_state the server sends when "Rejoin Voice" joins the call.
      resetRecordingUi();
      renderActiveCallPanel();
      prefillTicketDrawerForCall(mine);
      await refreshActiveCallEvents();
      showToast(`Recovered active ONGOING call ${mine.uuid} — click "Rejoin Voice" to attach audio.`, "warn");
    }
  } catch {
    // Non-fatal recovery check
  }
}

// =============================================================================
// Incoming Call Screen-Pop Modal
// =============================================================================

function showIncomingModal(incoming: IncomingCallDto): void {
  stopIncomingModal();
  state.incoming = incoming;

  const { call, context, priority, customer, ringExpiresAt } = incoming;

  const priBadge = byId("incPriorityBadge");
  priBadge.classList.toggle("hidden", !priority);
  if (priority) priBadge.textContent = `🚨 PRIORITY · ${call.callReason}`;

  const reasonBadge = byId("incReasonBadge");
  reasonBadge.textContent = call.callReason;
  reasonBadge.className = priority ? "badge badge-red" : "badge badge-teal";

  const typeBadge = byId("incCallerTypeBadge");
  typeBadge.textContent = `${call.callerType} · ${call.verificationStatus}`;
  typeBadge.className = call.callerType === "AUTHENTICATED" ? "badge badge-green" : "badge badge-amber";

  byId("incCallUuid").textContent = call.uuid;
  byId("incCallerName").textContent = customer?.fullName ?? call.guestName ?? "Tamu";
  byId("incCallerPhone").textContent = customer?.phone ?? call.guestPhone ?? "—";
  byId("incCallerCif").textContent = customer?.cif ?? "Unverified Guest";

  const ctxCard = byId("incContextCard");
  if (hasContext(context)) {
    ctxCard.classList.remove("hidden");
    byId("incTxRef").textContent = context.txRef ?? "—";
    byId("incTxType").textContent = context.txType ?? "—";
    byId("incTxStatus").textContent = context.txStatus ?? "—";
    byId("incCardLast4").textContent = context.cardLast4 ? `•••• ${context.cardLast4}` : "—";
  } else {
    ctxCard.classList.add("hidden");
  }

  byId<HTMLButtonElement>("incAnswerBtn").disabled = false;
  byId<HTMLButtonElement>("incRejectBtn").disabled = false;
  byId("incomingCallModal").classList.remove("hidden");

  const expiresMs = new Date(ringExpiresAt).getTime();
  const updateCountdown = () => {
    const remSec = Math.max(0, Math.ceil((expiresMs - Date.now()) / 1000));
    byId("incCountdown").textContent = `${remSec}s`;
    if (remSec <= 0) {
      byId("incCountdown").textContent = "Expired";
    }
  };
  updateCountdown();
  state.incomingTimer = setInterval(updateCountdown, 300);
}

function stopIncomingModal(): void {
  if (state.incomingTimer) {
    clearInterval(state.incomingTimer);
    state.incomingTimer = null;
  }
  state.incoming = null;
  byId("incomingCallModal").classList.add("hidden");
}

async function handleAnswerIncoming(): Promise<void> {
  if (!state.incoming) return;
  const inc = state.incoming;
  const ansBtn = byId<HTMLButtonElement>("incAnswerBtn");
  const rejBtn = byId<HTMLButtonElement>("incRejectBtn");
  ansBtn.disabled = true;
  rejBtn.disabled = true;

  try {
    const answered = await staffApi<AnswerCallDto>(`/api/calls/${encodeURIComponent(inc.call.uuid)}/answer`, {
      method: "POST",
    });
    const { session, ...callDto } = answered;

    stopIncomingModal();
    state.activeCall = callDto;
    state.activeCustomer = callDto.customer ?? inc.customer;
    state.activeContext = inc.context ?? {};
    state.activeCards = [];
    resetRecordingUi();

    switchTab("softphone");
    renderActiveCallPanel();
    prefillTicketDrawerForCall(callDto);
    void refreshActiveCallEvents();

    addLog("Call answered, joining call signaling & WebRTC", { uuid: callDto.uuid, icePolicy: icePolicy() });
    await attachVoiceToCall(session);
  } catch (err) {
    showToast(`Answer failed: ${errorMessage(err)}`, "danger");
    addLog("Answer failed", { error: errorMessage(err) });
    ansBtn.disabled = false;
    rejBtn.disabled = false;
  }
}

async function handleRejectIncoming(): Promise<void> {
  if (!state.incoming) return;
  const inc = state.incoming;
  const uuid = inc.call.uuid;
  const ansBtn = byId<HTMLButtonElement>("incAnswerBtn");
  const rejBtn = byId<HTMLButtonElement>("incRejectBtn");
  ansBtn.disabled = true;
  rejBtn.disabled = true;

  try {
    await staffApi<CallDto>(`/api/calls/${encodeURIComponent(uuid)}/reject`, { method: "POST" });
    // The reject's dispatch may already have rung this agent with another call (its incoming_call arrives before
    // this HTTP response): only close the popup if it still shows the call we rejected.
    if (state.incoming === inc) stopIncomingModal();
    addLog("Call rejected", { uuid });
    showToast(`Rejected call ${uuid}`);
  } catch (err) {
    showToast(`Reject failed: ${errorMessage(err)}`, "danger");
    ansBtn.disabled = false;
    rejBtn.disabled = false;
  }
}

// =============================================================================
// Tab 1: Softphone, Voice, Customer 360, Verification, Core Banking & Audit
// =============================================================================

async function attachVoiceToCall(session: RealtimeSession): Promise<void> {
  const callUuid = state.activeCall?.uuid ?? "";
  try {
    await voice.connectCallSocket(backendUrl(), session, (s) => {
      s.on("call_state", (call: CallDto) => {
        addLog("Event (Call Socket): call_state", { uuid: call.uuid, status: call.status, verif: call.verificationStatus });
        applyCallStateUpdate(call);
      });

      // Sent on join once answered and on every update (docs/realtime-api.md).
      s.on("caller_location", (payload: CallerLocationEvent) => {
        addLog("Event: caller_location", { sharedAt: payload.sharedAt });
        showCallerLocation(callUuid, payload);
      });

      s.on("consent_recorded", (payload: { decision: ConsentDecision }) => {
        addLog("Event: consent_recorded", payload);
        updateConsentBadge(payload.decision);
        showToast(
          payload.decision === "GIVEN" ? "Caller GAVE recording consent (REC lights up when the SFU records)" : "Caller DECLINED recording consent",
          payload.decision === "GIVEN" ? "info" : "warn",
        );
        void refreshActiveCallEvents();
      });

      s.on("hold_state", (payload: HoldStateEvent) => {
        addLog("Event: hold_state", payload);
        updateHoldState(payload);
        void refreshActiveCallEvents();
      });

      // Sent on join while ONGOING and after RECORDING_STARTED / RECORDING_STOPPED (docs/realtime-api.md).
      s.on("recording_state", (payload: RecordingStateEvent) => {
        addLog("Event: recording_state", payload);
        const wasActive = state.activeRecording.active;
        updateRecBadge(payload);
        if (payload.active && !wasActive) showToast("● Recording started (REC ON)");
        if (!payload.active && wasActive) showToast("Recording stopped (REC OFF)");
        void refreshActiveCallEvents();
      });

      s.on("peer_connection", (payload: { role: string; signaling: string; media: string }) => {
        if (payload.role === "CALLER") {
          const badge = byId("callPeerBadge");
          const ok = payload.media === "connected";
          badge.className = ok ? "badge badge-green" : "badge badge-amber";
          badge.textContent = `Caller Peer: sig=${payload.signaling} / media=${payload.media}`;
        }
      });

      s.on("card_blocked", (payload: { maskedNumber: string; blockRef: string; blockedAt: string }) => {
        addLog("Event: card_blocked", payload);
      });

      s.on("ticket_created", (payload: { ticketNumber: string; subject: string }) => {
        addLog("Event: ticket_created", payload);
      });
    });

    await voice.startMedia(session, icePolicy());
    updateMuteButtonUi();
  } catch (err) {
    mediaErrorToast("WebRTC media error", err);
    addLog("WebRTC media start error", { error: errorMessage(err) });
  }
}

function applyCallStateUpdate(call: CallDto): void {
  const prevStatus = state.activeCall?.status;
  state.activeCall = call;
  if (call.customer) state.activeCustomer = call.customer;

  if (call.status === "ONGOING") {
    updateHoldState(call.onHoldSince ? { onHold: true, since: call.onHoldSince } : { onHold: false });
  } else {
    updateHoldState({ onHold: false });
  }

  if (isFinalCallStatus(call.status)) {
    if (prevStatus && !isFinalCallStatus(prevStatus)) {
      // stopAll() closes the call socket, so the closing recording_state {active:false} cannot arrive here:
      // the SFU stops recording when the call ends, turn the badge off now.
      voice.stopAll();
      updateRecBadge({ active: false });
      showToast(`Call ${call.uuid} ${call.status} (WRAP_UP active — save notes or create a ticket)`, "info");
    }
  }

  renderActiveCallPanel();
  void refreshActiveCallEvents();
}

function stopElapsedTimer(): void {
  if (state.callElapsedTimer) {
    clearInterval(state.callElapsedTimer);
    state.callElapsedTimer = null;
  }
}

function startElapsedTimer(call: CallDto): void {
  stopElapsedTimer();
  const el = byId("callElapsedTimer");
  if (call.status !== "ONGOING" || !call.answeredAt) {
    el.textContent = fmtDuration(call.durationSec ?? 0);
    return;
  }
  const startMs = new Date(call.answeredAt).getTime();
  const tick = () => {
    const sec = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
    el.textContent = fmtDuration(sec);
  };
  tick();
  state.callElapsedTimer = setInterval(tick, 1000);
}

function updateMuteButtonUi(): void {
  const btn = byId<HTMLButtonElement>("muteBtn");
  // Without a live mic (prompt open, refused, or no device) the button asks for it again instead of muting.
  const micOff = micStateNow === "REQUESTING" || micStateNow === "BLOCKED";
  btn.disabled = micStateNow === "REQUESTING";
  btn.textContent =
    micStateNow === "REQUESTING" ? "⏳ Waiting for mic permission…" : micOff ? "🎤 Enable Mic" : voice.muted ? "🔇 Unmute" : "🎙️ Mute";
  btn.className = voice.muted || micOff ? "btn btn-orange btn-sm" : "btn btn-secondary btn-sm";
}

const MIC_BLOCKED_HINT = "Microphone not allowed: you can still hear the caller. Allow the mic in the browser, then click 🎤 Enable Mic.";

/** Toast for a failed media start: a refused mic still leaves the call listening. */
function mediaErrorToast(prefix: string, err: unknown): void {
  if (err instanceof MicrophoneError) showToast(MIC_BLOCKED_HINT, "warn");
  else showToast(`${prefix}: ${errorMessage(err)}`, "danger");
}

async function handleEnableMicrophone(): Promise<void> {
  try {
    await voice.enableMicrophone();
    showToast("Microphone active");
  } catch (err) {
    mediaErrorToast("Enabling the mic failed", err);
  }
}

function renderActiveCallPanel(): void {
  const call = state.activeCall;
  const placeholder = byId("noCallPlaceholder");
  const activeBody = byId("activeCallBody");
  const statusBadge = byId("callStatusBadge");
  const clearBtn = byId("clearEndedCallBtn");
  const notesInput = byId<HTMLTextAreaElement>("agentNotesInput");
  const saveNotesBtn = byId<HTMLButtonElement>("saveNotesBtn");
  const refreshEventsBtn = byId<HTMLButtonElement>("refreshCallEventsBtn");

  // Every way a call ends or is replaced renders this panel.
  if (locationCallUuid && (call?.uuid !== locationCallUuid || isFinalCallStatus(call.status))) clearCallerLocation();

  if (!call) {
    stopElapsedTimer();
    stopHoldTimer();
    placeholder.classList.remove("hidden");
    activeBody.classList.add("hidden");
    statusBadge.className = "badge";
    statusBadge.textContent = "IDLE";
    clearBtn.classList.add("hidden");
    saveNotesBtn.disabled = true;
    refreshEventsBtn.disabled = true;
    byId("cust360Empty").classList.remove("hidden");
    byId("cust360Body").classList.add("hidden");
    startVerificationPanelFor(null);
    byId("verifStatusBadge").className = "badge";
    byId("verifStatusBadge").textContent = "—";
    byId("callEventsList").innerHTML = `<div class="small muted">No call selected.</div>`;
    setTicketNeedsVerification(false);
    return;
  }

  placeholder.classList.add("hidden");
  activeBody.classList.remove("hidden");

  const ongoing = call.status === "ONGOING";
  const canEditNotes = call.status === "ONGOING" || call.status === "ENDED";

  statusBadge.className = badgeClassForCallStatus(call.status);
  statusBadge.textContent = call.status;
  clearBtn.classList.toggle("hidden", !isFinalCallStatus(call.status));

  byId("callUuidText").textContent = call.uuid;

  const reasonBadge = byId("callReasonBadge");
  reasonBadge.textContent = call.callReason;
  reasonBadge.className = isPriorityCallReason(call.callReason) ? "badge badge-red" : "badge badge-teal";

  const callerTypeBadge = byId("callCallerTypeBadge");
  callerTypeBadge.textContent = call.callerType;
  callerTypeBadge.className = call.callerType === "AUTHENTICATED" ? "badge badge-green" : "badge badge-amber";

  byId<HTMLButtonElement>("muteBtn").disabled = !ongoing;
  byId<HTMLButtonElement>("restartIceBtn").disabled = !ongoing;
  byId<HTMLButtonElement>("rejoinVoiceBtn").disabled = !ongoing;
  byId<HTMLButtonElement>("endCallBtn").disabled = !ongoing;
  updateMuteButtonUi();
  renderHoldUi();
  startElapsedTimer(call);

  if (call.agentNotes !== null && document.activeElement !== notesInput) {
    notesInput.value = call.agentNotes;
  }
  saveNotesBtn.disabled = !canEditNotes;
  refreshEventsBtn.disabled = false;

  renderCustomer360Panel(call);
}

function renderCustomer360Panel(call: CallDto): void {
  byId("cust360Empty").classList.add("hidden");
  byId("cust360Body").classList.remove("hidden");
  startVerificationPanelFor(call.uuid);

  const verifBadge = byId("verifStatusBadge");
  verifBadge.textContent = call.verificationStatus;
  verifBadge.className =
    call.verificationStatus === "LOGGED_IN" || call.verificationStatus === "VERIFIED"
      ? "badge badge-green"
      : call.verificationStatus === "FAILED"
        ? "badge badge-red"
        : "badge badge-amber";

  const customer = call.customer ?? state.activeCustomer;
  byId("c360Name").textContent = customer?.fullName ?? call.guestName ?? (call.callerType === "GUEST" ? "Tamu" : "—");
  byId("c360Phone").textContent = customer?.phone ?? call.guestPhone ?? "—";
  byId("c360Cif").textContent =
    customer?.cif ?? (call.customerId !== null ? `Customer #${call.customerId}` : "Unlinked Guest");

  const ctxCard = byId("c360ContextCard");
  if (hasContext(state.activeContext)) {
    ctxCard.classList.remove("hidden");
    byId("c360TxRef").textContent = state.activeContext.txRef ?? "—";
    byId("c360TxType").textContent = state.activeContext.txType ?? "—";
    byId("c360TxStatus").textContent = state.activeContext.txStatus ?? "—";
    byId("c360CardLast4").textContent = state.activeContext.cardLast4 ? `•••• ${state.activeContext.cardLast4}` : "—";
  } else {
    ctxCard.classList.add("hidden");
  }

  const ongoing = call.status === "ONGOING";
  const step = verificationStep(call);
  const actionsOpen = step === "OPEN" || step === "ACTIONS";
  const attemptsText = `Attempts left: ${Math.max(0, 3 - call.failedVerifications)} of 3`;

  renderVerificationSteps(step);
  byId("verifyGuestPanel").classList.toggle("hidden", step !== "IDENTITY");
  byId("transactionCheckPanel").classList.toggle("hidden", step !== "TRANSACTIONS");
  byId("verifyFailedBanner").classList.toggle("hidden", step !== "LOCKED");
  byId("protectiveActionsPanel").classList.toggle("hidden", !actionsOpen);
  // The backend refuses a ticket for an answered call until the caller is known (409 CALLER_NOT_VERIFIED).
  // The three questions are enough: tickets do not need the transaction check.
  setTicketNeedsVerification(step === "IDENTITY" || step === "LOCKED");

  if (step !== "TRANSACTIONS" || !ongoing) state.transactions = null;
  byId("txAttemptsText").textContent = attemptsText;
  renderTransactionCheck(ongoing); // in every step: it also empties the hidden table

  if (step === "IDENTITY") {
    byId("verifyAttemptsText").textContent = attemptsText;
    byId("verifyEmergencyHint").classList.toggle("hidden", call.callReason !== "BLOCK_CARD" && call.callReason !== "FRAUD_REPORT");
    const phoneInput = byId<HTMLInputElement>("verifyPhone");
    if (!phoneInput.value && call.guestPhone) phoneInput.value = call.guestPhone;
    byId<HTMLButtonElement>("verifySubmitBtn").disabled = !ongoing;
  }

  if (actionsOpen) {
    byId("actionsOpenText").innerHTML =
      step === "OPEN"
        ? "<strong>Logged in to wondr.</strong> No checks needed: card and fraud actions are open."
        : "<strong>Identity and transactions confirmed.</strong> Card and fraud actions are open for the rest of this call.";
    byId<HTMLButtonElement>("loadCardsBtn").disabled = !ongoing;
    byId<HTMLButtonElement>("fraudSubmitBtn").disabled = !ongoing;
    renderCardsTable(ongoing);
  }
}

/** The verification part of the panel belongs to one call: for another one (or none), nothing typed or shown remains. */
function startVerificationPanelFor(callUuid: string | null): void {
  if (state.verificationCallUuid === callUuid) return;
  state.verificationCallUuid = callUuid;
  state.transactions = null;
  byId<HTMLFormElement>("verifyGuestForm").reset();
  byId<HTMLFormElement>("txLookupForm").reset();
  byId<HTMLFormElement>("fraudReportForm").reset();
  renderTransactionKeyInput();
  renderTransactionCheck(false);
  for (const id of ["verifyResultBox", "txResultBox", "cardBlockBanner"]) byId(id).classList.add("hidden");
}

/** Guests see where they are in the three steps; a logged-in caller has none. */
function renderVerificationSteps(step: VerificationStep): void {
  byId("verificationSteps").classList.toggle("hidden", step === "OPEN");
  const current = { OPEN: -1, IDENTITY: 0, TRANSACTIONS: 1, ACTIONS: 2, LOCKED: -1 }[step];
  ["stepIdentity", "stepTransactions", "stepActions"].forEach((id, i) => {
    const item = byId(id);
    const itemState = i === current ? "current" : i < current ? "done" : "locked";
    item.dataset.state = itemState;
    if (itemState === "current") item.setAttribute("aria-current", "step");
    else item.removeAttribute("aria-current");
    item.querySelector(".step-mark")!.textContent = itemState === "done" ? "✓" : itemState === "locked" ? "🔒" : String(i + 1);
  });
}

/** Locks the follow-up ticket form while the active call's caller is still unverified. */
function setTicketNeedsVerification(needed: boolean): void {
  byId<HTMLButtonElement>("createTicketBtn").disabled = needed;
  byId("ticketVerifyHint").classList.toggle("hidden", !needed);
}

function prefillTicketDrawerForCall(call: CallDto): void {
  const cat = categoryForCallReason(call.callReason);
  const pri = defaultPriorityForCategory(cat);
  byId<HTMLInputElement>("ticketCallUuid").value = call.uuid;
  byId<HTMLSelectElement>("ticketCategory").value = cat;
  byId<HTMLSelectElement>("ticketPriority").value = pri;
  byId<HTMLInputElement>("ticketContactPhone").value = call.guestPhone ?? "";
}

async function handleEndCall(): Promise<void> {
  if (!state.activeCall) return;
  const uuid = state.activeCall.uuid;
  const notes = byId<HTMLTextAreaElement>("agentNotesInput").value.trim();
  const btn = byId<HTMLButtonElement>("endCallBtn");
  btn.disabled = true;

  try {
    const ended = await staffApi<CallDto>(`/api/calls/${encodeURIComponent(uuid)}/end`, {
      method: "POST",
      body: notes ? { notes } : {},
    });
    voice.stopAll();
    state.activeCall = ended;
    renderActiveCallPanel();
    void refreshActiveCallEvents();
    addLog("Call ended by agent", { uuid, durationSec: ended.durationSec });
    showToast(`Call ${uuid} ended — you are now in WRAP_UP.`);
  } catch (err) {
    showToast(`End call failed: ${errorMessage(err)}`, "danger");
    btn.disabled = false;
  }
}

async function handleRejoinVoice(): Promise<void> {
  if (!state.activeCall) return;
  const uuid = state.activeCall.uuid;
  try {
    const res = await staffApi<CreateSessionDto>(`/api/calls/${encodeURIComponent(uuid)}/session`, { method: "POST" });
    state.activeCall = res.call;
    if (res.call.customer) state.activeCustomer = res.call.customer;
    renderActiveCallPanel();
    await attachVoiceToCall(res.session);
    showToast("Rejoined call audio session");
  } catch (err) {
    mediaErrorToast("Rejoin voice failed", err);
  }
}

async function handleSaveNotes(): Promise<void> {
  if (!state.activeCall) return;
  const uuid = state.activeCall.uuid;
  const notes = byId<HTMLTextAreaElement>("agentNotesInput").value;
  const btn = byId<HTMLButtonElement>("saveNotesBtn");
  btn.disabled = true;

  try {
    const updated = await staffApi<CallDto>(`/api/calls/${encodeURIComponent(uuid)}/notes`, {
      method: "PUT",
      body: { notes },
    });
    state.activeCall = updated;
    byId("notesSavedHint").textContent = `Saved ${fmtTime(new Date().toISOString())}`;
    addLog("Notes saved", { uuid });
    showToast("Agent notes saved");
  } catch (err) {
    showToast(`Save notes failed: ${errorMessage(err)}`, "danger");
  } finally {
    btn.disabled = false;
  }
}

async function handleVerifyGuest(ev: Event): Promise<void> {
  ev.preventDefault();
  if (!state.activeCall) return;
  const uuid = state.activeCall.uuid;

  const phone = byId<HTMLInputElement>("verifyPhone").value.trim();
  const birthDate = byId<HTMLInputElement>("verifyBirthDate").value.trim();
  const motherMaidenName = byId<HTMLInputElement>("verifyMotherName").value.trim();
  const resultBox = byId("verifyResultBox");
  const btn = byId<HTMLButtonElement>("verifySubmitBtn");

  btn.disabled = true;
  resultBox.classList.add("hidden");

  try {
    const res = await staffApi<VerificationDto>(`/api/calls/${encodeURIComponent(uuid)}/verify`, {
      method: "POST",
      body: { phone, birthDate, motherMaidenName },
    });
    addLog("Verification response", res);

    // Refresh full call record to get updated customerId / verificationStatus / failedVerifications
    const fresh = await staffApi<CallDto>(`/api/calls/${encodeURIComponent(uuid)}`);
    state.activeCall = fresh;

    if (res.match) {
      if (res.customer) {
        state.activeCustomer = {
          cif: res.customer.cif,
          fullName: res.customer.fullName,
          phone: res.customer.phone,
        };
      }
      resultBox.className = "alert-box alert-success";
      resultBox.textContent = "Verification matched! Caller is now VERIFIED.";
      resultBox.classList.remove("hidden");
      showToast("Guest caller VERIFIED via Core Banking!");
    } else if (res.verificationStatus === "FAILED") {
      showToast("Verification LOCKED (FAILED) after 3 attempts — Supervisor alerted!", "danger");
    } else {
      resultBox.className = "alert-box alert-danger";
      resultBox.textContent = `Verification did not match. Attempts remaining: ${res.attemptsLeft}`;
      resultBox.classList.remove("hidden");
      showToast(`Verification mismatch (${res.attemptsLeft} attempts left)`, "warn");
    }

    renderActiveCallPanel();
    void refreshActiveCallEvents();
  } catch (err) {
    resultBox.className = "alert-box alert-danger";
    resultBox.textContent = errorMessage(err);
    resultBox.classList.remove("hidden");
    showToast(errorMessage(err), "danger");
  } finally {
    btn.disabled = state.activeCall?.status !== "ONGOING";
  }
}

// ---- Transaction check (step 2, guests only)

const transactionKeyKind = (): "ACCOUNT" | "CARD" =>
  document.querySelector<HTMLInputElement>('input[name="txKeyKind"]:checked')?.value === "CARD" ? "CARD" : "ACCOUNT";

/** The one input takes an account number or 4 card digits, depending on the choice above it. */
function renderTransactionKeyInput(): void {
  const card = transactionKeyKind() === "CARD";
  const input = byId<HTMLInputElement>("txKeyInput");
  const label = card ? "Card last 4 digits" : "Account number";
  input.placeholder = label;
  input.setAttribute("aria-label", label);
  input.maxLength = card ? 4 : 30;
}

const fmtRupiah = (amount: number): string => `Rp${new Intl.NumberFormat("id-ID").format(amount)}`;

function renderTransactionCheck(ongoing: boolean): void {
  byId<HTMLButtonElement>("txLookupBtn").disabled = !ongoing || state.transactionBusy;
  byId<HTMLButtonElement>("txConfirmBtn").disabled = !ongoing || state.transactionBusy;
  byId<HTMLButtonElement>("txRejectBtn").disabled = !ongoing || state.transactionBusy;

  const list = state.transactions;
  byId("txListPanel").classList.toggle("hidden", list === null);
  byId("txAskHint").classList.toggle("hidden", !list?.length);
  byId("txTableWrap").classList.toggle("hidden", !list?.length);
  byId("txEmptyNote").classList.toggle("hidden", list?.length !== 0);
  const now = new Date();
  byId("txTbody").innerHTML = (list ?? [])
    .map((t) => {
      const fresh = isFreshTransaction(t.occurredAt, now)
        ? `<div><span class="badge badge-amber">Under 24 hours: ask about an older one</span></div>`
        : "";
      return `<tr>
        <td class="mono small">${escapeHtml(fmtDateTime(t.occurredAt))}${fresh}</td>
        <td>${escapeHtml(t.type)}</td>
        <td class="mono">${escapeHtml(fmtRupiah(t.amount))} ${t.direction === "DEBIT" ? "out" : "in"}</td>
        <td>${escapeHtml(t.counterparty ?? "—")}</td>
      </tr>`;
    })
    .join("");
}

function showTransactionResult(variant: "success" | "danger", text: string): void {
  const box = byId("txResultBox");
  box.className = `alert-box alert-${variant}`;
  box.textContent = text;
}

/**
 * One request of the transaction check. The agent may be on another call by the time it answers: then nothing of
 * it is shown. The call is loaded again afterwards, because its status, attempts and step may have changed.
 */
async function runTransactionStep<T>(path: string, body: unknown, onAnswer: (answer: T) => void): Promise<void> {
  const uuid = state.activeCall?.uuid;
  if (!uuid || state.transactionBusy) return;
  const stillHere = () => state.activeCall?.uuid === uuid;
  state.transactionBusy = true;
  byId("txResultBox").classList.add("hidden");
  renderTransactionCheck(true);

  try {
    const answer = await staffApi<T>(`/api/calls/${encodeURIComponent(uuid)}/${path}`, { method: "POST", body });
    if (stillHere()) onAnswer(answer);
  } catch (err) {
    if (stillHere()) showTransactionResult("danger", errorMessage(err));
  }
  try {
    const fresh = await staffApi<CallDto>(`/api/calls/${encodeURIComponent(uuid)}`);
    if (stillHere()) state.activeCall = fresh;
  } catch {
    // The call_state event brings the same data.
  }
  state.transactionBusy = false;
  renderActiveCallPanel();
  void refreshActiveCallEvents();
}

function reportFailedAttempt(res: { verificationStatus: VerificationStatus; attemptsLeft: number }, text: string): void {
  if (res.verificationStatus === "FAILED") showToast("Verification LOCKED (FAILED) after 3 attempts — Supervisor alerted!", "danger");
  else showTransactionResult("danger", `${text} Attempts left: ${res.attemptsLeft} of 3.`);
}

async function handleTransactionLookup(ev: Event): Promise<void> {
  ev.preventDefault();
  const kind = transactionKeyKind();
  const value = byId<HTMLInputElement>("txKeyInput").value.trim();
  state.transactions = null; // an earlier list must not be decided on after a new lookup
  await runTransactionStep<TransactionCheckDto>("transaction-check", kind === "CARD" ? { cardLast4: value } : { accountNumber: value }, (res) => {
    state.transactions = res.transactions;
    addLog("Transaction check", { match: res.match, attemptsLeft: res.attemptsLeft, count: res.transactions?.length ?? 0 });
    if (!res.match) reportFailedAttempt(res, `This ${kind === "CARD" ? "card" : "account number"} is not the caller's.`);
  });
}

async function handleTransactionDecision(confirmed: boolean): Promise<void> {
  await runTransactionStep<TransactionDecisionDto>("transaction-check/decision", { confirmed }, (res) => {
    state.transactions = null;
    addLog("Transaction check decision", res);
    if (res.transactionCheckPassed) showToast("Transactions confirmed: card and fraud actions are open");
    else reportFailedAttempt(res, "The caller did not know the transactions. Look them up again to retry.");
  });
}

async function handleLoadCards(): Promise<void> {
  if (!state.activeCall) return;
  const uuid = state.activeCall.uuid;
  const btn = byId<HTMLButtonElement>("loadCardsBtn");
  btn.disabled = true;

  try {
    const cards = await staffApi<CardDto[]>(`/api/calls/${encodeURIComponent(uuid)}/cards`);
    state.activeCards = cards;
    addLog("Loaded customer cards", { count: cards.length });
    renderCardsTable(state.activeCall.status === "ONGOING");
  } catch (err) {
    showToast(`Failed to load cards: ${errorMessage(err)}`, "danger");
  } finally {
    btn.disabled = state.activeCall?.status !== "ONGOING";
  }
}

function renderCardsTable(ongoing: boolean): void {
  const wrap = byId("cardsTableWrap");
  const tbody = byId("cardsTbody");
  if (state.activeCards.length === 0) {
    wrap.classList.add("hidden");
    tbody.innerHTML = "";
    return;
  }
  wrap.classList.remove("hidden");
  tbody.innerHTML = state.activeCards
    .map((c) => {
      const blocked = c.status === "BLOCKED";
      const statusCls = blocked ? "badge badge-red" : "badge badge-green";
      const actionCell = blocked
        ? `<span class="small muted">Already blocked</span>`
        : `<div class="row" style="gap:6px;flex-wrap:nowrap;">
             <select data-block-reason="${c.id}" style="width:auto;padding:4px 6px;font-size:12px;">
               <option value="LOST">LOST</option>
               <option value="STOLEN">STOLEN</option>
               <option value="FRAUD">FRAUD</option>
               <option value="OTHER">OTHER</option>
             </select>
             <button type="button" class="btn btn-danger btn-sm" data-block-card="${c.id}" ${ongoing ? "" : "disabled"}>Block Card</button>
           </div>`;
      return `<tr>
        <td>${escapeHtml(c.cardType)}</td>
        <td class="mono">${escapeHtml(c.maskedNumber)}</td>
        <td class="mono">${escapeHtml(c.maskedAccountNumber)}</td>
        <td><span class="${statusCls}">${escapeHtml(c.status)}</span></td>
        <td>${actionCell}</td>
      </tr>`;
    })
    .join("");
}

async function handleBlockCard(cardId: number): Promise<void> {
  if (!state.activeCall) return;
  const uuid = state.activeCall.uuid;
  const sel = document.querySelector<HTMLSelectElement>(`select[data-block-reason="${cardId}"]`);
  const reason = (sel?.value ?? "LOST") as CardBlockReason;

  try {
    const res = await staffApi<CardBlockedDto>(`/api/calls/${encodeURIComponent(uuid)}/cards/${cardId}/block`, {
      method: "POST",
      body: { reason },
    });
    const banner = byId("cardBlockBanner");
    banner.innerHTML = `<strong>✓ Card Blocked!</strong> Core Ref: <span class="mono">${escapeHtml(res.blockRef)}</span> · ${escapeHtml(fmtDateTime(res.blockedAt))}`;
    banner.classList.remove("hidden");

    state.activeCards = state.activeCards.map((c) => (c.id === cardId ? { ...c, status: "BLOCKED" } : c));
    renderCardsTable(state.activeCall.status === "ONGOING");
    addLog("Card blocked", res);
    showToast(`Card #${cardId} blocked (${res.blockRef})`);
    void refreshActiveCallEvents();
  } catch (err) {
    showToast(`Block card failed: ${errorMessage(err)}`, "danger");
  }
}

async function handleReportFraud(ev: Event): Promise<void> {
  ev.preventDefault();
  if (!state.activeCall) return;
  const uuid = state.activeCall.uuid;
  const input = byId<HTMLInputElement>("fraudSummaryInput");
  const summary = input.value.trim();
  if (!summary) return;

  const btn = byId<HTMLButtonElement>("fraudSubmitBtn");
  btn.disabled = true;

  try {
    await staffApi<CallDto>(`/api/calls/${encodeURIComponent(uuid)}/fraud-report`, {
      method: "POST",
      body: { summary },
    });
    input.value = "";
    addLog("Fraud reported", { uuid, summary });
    showToast("Fraud report recorded & Supervisor SSE alerted!", "warn");
    void refreshActiveCallEvents();
  } catch (err) {
    showToast(`Report fraud failed: ${errorMessage(err)}`, "danger");
  } finally {
    btn.disabled = state.activeCall?.status !== "ONGOING";
  }
}

async function refreshActiveCallEvents(): Promise<void> {
  if (!state.activeCall) return;
  const uuid = state.activeCall.uuid;
  try {
    const events = await staffApi<CallEventDto[]>(`/api/calls/${encodeURIComponent(uuid)}/events`);
    // Sync context & recording consent from persisted audit events if needed
    for (const e of events) {
      if (e.type === "CREATED" && e.detail && !hasContext(state.activeContext)) {
        const parsed = parseContextDetail(e.detail);
        if (hasContext(parsed)) {
          state.activeContext = parsed;
          if (state.activeCall) renderCustomer360Panel(state.activeCall);
        }
      }
      if (e.type === "RECORDING_CONSENT_GIVEN" && state.activeConsent !== "GIVEN") {
        updateConsentBadge("GIVEN");
      } else if (e.type === "RECORDING_CONSENT_DECLINED" && state.activeConsent !== "DECLINED") {
        updateConsentBadge("DECLINED");
      }
    }
    renderCallEventsInto(byId("callEventsList"), events);
  } catch (err) {
    addLog("Failed to load call events", { uuid, error: errorMessage(err) });
  }
}

function renderCallEventsInto(container: HTMLElement, events: CallEventDto[]): void {
  if (events.length === 0) {
    container.innerHTML = `<div class="small muted">No audit events recorded yet.</div>`;
    return;
  }
  container.innerHTML = events
    .map((e) => {
      const actor = e.actorId !== null ? `${e.actorType} #${e.actorId}` : e.actorType;
      const badgeCls =
        e.type.includes("FAILED") || e.type === "FRAUD_REPORTED" || e.type === "CARD_BLOCKED"
          ? "badge badge-red"
          : e.type === "VERIFIED" || e.type === "ANSWERED" || e.type === "RECORDING_CONSENT_GIVEN"
            ? "badge badge-green"
            : "badge badge-teal";
      return `<div class="timeline-item">
        <div class="row" style="justify-content:space-between;">
          <div class="row" style="gap:6px;">
            <span class="${badgeCls}">${escapeHtml(e.type)}</span>
            <span class="small muted">${escapeHtml(actor)}</span>
          </div>
          <span class="small muted mono">${escapeHtml(fmtTime(e.occurredAt))}</span>
        </div>
        ${e.detail ? `<div class="small mono" style="color:var(--ink-2);word-break:break-word;">${escapeHtml(e.detail)}</div>` : ""}
      </div>`;
    })
    .join("");
}

async function handleCreateMiniTicket(ev: Event): Promise<void> {
  ev.preventDefault();
  const callUuid = byId<HTMLInputElement>("ticketCallUuid").value.trim();
  const category = byId<HTMLSelectElement>("ticketCategory").value as TicketCategory;
  const priority = byId<HTMLSelectElement>("ticketPriority").value as TicketPriority;
  const subject = byId<HTMLInputElement>("ticketSubject").value.trim();
  const description = byId<HTMLTextAreaElement>("ticketDescription").value.trim();
  const contactPhone = byId<HTMLInputElement>("ticketContactPhone").value.trim();
  const fb = byId("createTicketFeedback");
  const btn = byId<HTMLButtonElement>("createTicketBtn");

  btn.disabled = true;
  fb.classList.add("hidden");

  try {
    const created = await staffApi<StaffTicketDetailDto>("/api/tickets", {
      method: "POST",
      body: { callUuid, category, priority, subject, description, ...(contactPhone ? { contactPhone } : {}) },
    });
    fb.className = "alert-box alert-success";
    fb.innerHTML = `Created <strong class="mono">${escapeHtml(created.ticketNumber)}</strong> · SLA due ${escapeHtml(fmtDateTime(created.slaDueAt))}
      <button type="button" class="btn btn-ghost btn-sm" style="margin-left:8px;" data-jump-ticket="${escapeHtml(created.ticketNumber)}">Inspect Ticket ↗</button>`;
    fb.classList.remove("hidden");

    byId<HTMLInputElement>("ticketSubject").value = "";
    byId<HTMLTextAreaElement>("ticketDescription").value = "";
    addLog("Mini-ticket created", { ticketNumber: created.ticketNumber, callUuid });
    showToast(`Ticket ${created.ticketNumber} created!`);
    if (state.activeCall?.uuid === callUuid) void refreshActiveCallEvents();
  } catch (err) {
    fb.className = "alert-box alert-danger";
    fb.textContent = errorMessage(err);
    fb.classList.remove("hidden");
    showToast(errorMessage(err), "danger");
  } finally {
    btn.disabled = !byId("ticketVerifyHint").classList.contains("hidden");
  }
}

// =============================================================================
// Tab 2: Mini-Tickets Board & Ticket Inspector
// =============================================================================

async function loadTickets(): Promise<void> {
  const params = new URLSearchParams();
  params.set("pageSize", "50");

  const status = byId<HTMLSelectElement>("fltTicketStatus").value;
  const category = byId<HTMLSelectElement>("fltTicketCategory").value;
  const q = byId<HTMLInputElement>("fltTicketQ").value.trim();
  const overdue = byId<HTMLInputElement>("fltTicketOverdue").checked;
  const mine = byId<HTMLInputElement>("fltTicketMine").checked;

  if (status) params.set("status", status);
  if (category) params.set("category", category);
  if (q) params.set("q", q);
  if (overdue) params.set("overdue", "true");
  if (mine) params.set("assignedTo", "me");

  const tbody = byId("ticketsTbody");
  try {
    const res = await staffApi<PageDto<StaffTicketDto>>(`/api/tickets?${params.toString()}`);
    byId("ticketsCountBadge").textContent = `${res.total} ticket${res.total === 1 ? "" : "s"}`;

    if (res.items.length === 0) {
      tbody.innerHTML = `<tr><td colspan="8" class="muted">No tickets match the current filter.</td></tr>`;
      return;
    }

    tbody.innerHTML = res.items
      .map((t) => {
        const overdueBadge = t.overdue ? ` <span class="badge badge-red badge-pulse">OVERDUE</span>` : "";
        return `<tr>
          <td class="mono" style="font-weight:700;">${escapeHtml(t.ticketNumber)}</td>
          <td>${escapeHtml(t.subject)}</td>
          <td><span class="badge">${escapeHtml(t.category)}</span></td>
          <td><span class="${badgeClassForPriority(t.priority)}">${escapeHtml(t.priority)}</span></td>
          <td><span class="${badgeClassForTicketStatus(t.status)}">${escapeHtml(t.status)}</span></td>
          <td>${t.assignedTo ? escapeHtml(t.assignedTo.fullName) : `<span class="muted">Unassigned</span>`}</td>
          <td class="mono small">${escapeHtml(fmtDateTime(t.slaDueAt))}${overdueBadge}</td>
          <td><button type="button" class="btn btn-secondary btn-sm" data-view-ticket="${escapeHtml(t.ticketNumber)}">View</button></td>
        </tr>`;
      })
      .join("");
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="8" style="color:var(--red);">${escapeHtml(errorMessage(err))}</td></tr>`;
  }
}

async function inspectTicket(ticketNo: string): Promise<void> {
  state.selectedTicketNo = ticketNo;
  try {
    const detail = await staffApi<StaffTicketDetailDto>(`/api/tickets/${encodeURIComponent(ticketNo)}`);
    state.selectedTicket = detail;
    renderTicketInspector(detail);
  } catch (err) {
    showToast(`Failed to load ticket ${ticketNo}: ${errorMessage(err)}`, "danger");
  }
}

function renderTicketInspector(t: StaffTicketDetailDto): void {
  byId("ticketInspectorEmpty").classList.add("hidden");
  byId("ticketInspectorBody").classList.remove("hidden");

  byId("inspTicketNo").textContent = t.ticketNumber;
  const stBadge = byId("inspStatusBadge");
  stBadge.className = badgeClassForTicketStatus(t.status);
  stBadge.textContent = t.status;

  const prBadge = byId("inspPriorityBadge");
  prBadge.className = badgeClassForPriority(t.priority);
  prBadge.textContent = t.priority;

  byId("inspCategoryBadge").textContent = t.category;
  byId("inspOverdueBadge").classList.toggle("hidden", !t.overdue);

  byId("inspSubject").textContent = t.subject;
  byId("inspDescription").textContent = t.description;
  byId("inspCallUuid").textContent = t.callUuid ?? "—";
  byId("inspCustomer").textContent = t.customer ? `${t.customer.fullName} (${t.customer.cif})` : "Guest / Unlinked";
  byId("inspPhone").textContent = t.contactPhone ?? "—";
  byId("inspAssignee").textContent = t.assignedTo ? `${t.assignedTo.fullName} (#${t.assignedTo.id})` : "Unassigned";
  byId("inspSlaDue").textContent = fmtDateTime(t.slaDueAt);
  byId("inspDates").textContent = `${fmtDateTime(t.createdAt)} / ${t.resolvedAt ? fmtDateTime(t.resolvedAt) : "Open"}`;

  const resBox = byId("inspResolutionBox");
  if (t.resolutionNotes) {
    resBox.classList.remove("hidden");
    byId("inspResolutionText").textContent = t.resolutionNotes;
  } else {
    resBox.classList.add("hidden");
  }

  // Write forms visible for AGENT & SUPERVISOR on open tickets only (ADMIN is read-only)
  const closed = t.status === "COMPLETED" || t.status === "CANCELLED";
  const canWrite = state.staff !== null && state.staff.role !== "ADMIN" && !closed;
  byId("ticketWriteSection").classList.toggle("hidden", !canWrite);

  if (canWrite) {
    byId<HTMLSelectElement>("updTicketStatus").value = "";
    byId<HTMLSelectElement>("updTicketPriority").value = "";
    byId<HTMLInputElement>("updTicketAssign").value = t.assignedTo ? String(t.assignedTo.id) : "";
    byId<HTMLTextAreaElement>("updTicketMessage").value = "";
    byId<HTMLTextAreaElement>("updTicketResolution").value = "";
  }

  const timeline = byId("inspEventsTimeline");
  if (t.events.length === 0) {
    timeline.innerHTML = `<div class="small muted">No events yet.</div>`;
  } else {
    timeline.innerHTML = t.events
      .map((e) => {
        const visBadge = e.isPublic
          ? `<span class="badge badge-teal">PUBLIC</span>`
          : `<span class="badge badge-amber">INTERNAL</span>`;
        const transition =
          e.fromStatus || e.toStatus ? ` <span class="mono small">${escapeHtml(e.fromStatus ?? "—")} → ${escapeHtml(e.toStatus ?? "—")}</span>` : "";
        const who = e.actorName ? `${e.actorName} (${e.actorType})` : e.actorType;
        return `<div class="timeline-item ${e.isPublic ? "public" : "internal"}">
          <div class="row" style="justify-content:space-between;">
            <div class="row" style="gap:6px;">
              ${visBadge}
              <strong style="font-size:12px;">${escapeHtml(e.type)}</strong>
              ${transition}
            </div>
            <span class="small muted mono">${escapeHtml(fmtDateTime(e.occurredAt))}</span>
          </div>
          <div class="small muted">${escapeHtml(who)}</div>
          ${e.message ? `<div style="white-space:pre-wrap;font-size:12.5px;">${escapeHtml(e.message)}</div>` : ""}
        </div>`;
      })
      .join("");
  }
}

async function handleUpdateTicket(ev: Event): Promise<void> {
  ev.preventDefault();
  if (!state.selectedTicket) return;
  const ticketNo = state.selectedTicket.ticketNumber;

  const statusVal = byId<HTMLSelectElement>("updTicketStatus").value;
  const priorityVal = byId<HTMLSelectElement>("updTicketPriority").value;
  const assignRaw = byId<HTMLInputElement>("updTicketAssign").value.trim();
  const messageVal = byId<HTMLTextAreaElement>("updTicketMessage").value.trim();
  const resolutionVal = byId<HTMLTextAreaElement>("updTicketResolution").value.trim();

  const payload: {
    status?: TicketStatus;
    priority?: TicketPriority;
    assignedTo?: number;
    message?: string;
    resolutionNotes?: string;
  } = {};

  if (statusVal) payload.status = statusVal as TicketStatus;
  if (priorityVal) payload.priority = priorityVal as TicketPriority;
  if (assignRaw) {
    const num = Number(assignRaw);
    if (Number.isInteger(num) && num > 0 && num !== state.selectedTicket.assignedTo?.id) {
      payload.assignedTo = num;
    }
  }
  if (messageVal) payload.message = messageVal;
  if (resolutionVal) payload.resolutionNotes = resolutionVal;

  if (Object.keys(payload).length === 0) {
    showToast("No changes selected to update.", "warn");
    return;
  }

  try {
    const updated = await staffApi<StaffTicketDetailDto>(`/api/tickets/${encodeURIComponent(ticketNo)}`, {
      method: "PATCH",
      body: payload,
    });
    state.selectedTicket = updated;
    renderTicketInspector(updated);
    addLog("Ticket updated", { ticketNumber: ticketNo, payload });
    showToast(`Ticket ${ticketNo} updated (${updated.status})`);
    void loadTickets();
  } catch (err) {
    showToast(`Update ticket failed: ${errorMessage(err)}`, "danger");
  }
}

async function handleAddTicketNote(ev: Event): Promise<void> {
  ev.preventDefault();
  if (!state.selectedTicket) return;
  const ticketNo = state.selectedTicket.ticketNumber;
  const msgInput = byId<HTMLTextAreaElement>("noteMessageInput");
  const isPublic = byId<HTMLInputElement>("noteIsPublicCheck").checked;
  const message = msgInput.value.trim();
  if (!message) return;

  try {
    const updated = await staffApi<StaffTicketDetailDto>(`/api/tickets/${encodeURIComponent(ticketNo)}/notes`, {
      method: "POST",
      body: { message, isPublic },
    });
    msgInput.value = "";
    state.selectedTicket = updated;
    renderTicketInspector(updated);
    addLog("Ticket note added", { ticketNumber: ticketNo, isPublic });
    showToast(isPublic ? "Public update added to ticket" : "Internal note added to ticket");
  } catch (err) {
    showToast(`Add note failed: ${errorMessage(err)}`, "danger");
  }
}

// =============================================================================
// Tab 3: Supervisor Live Wallboard (SSE + Snapshot + Callbacks)
// =============================================================================

async function fetchDashboardSnapshot(): Promise<void> {
  try {
    const snap = await staffApi<DashboardSnapshotDto>("/api/dashboard/snapshot");
    renderWallboardSnapshot(snap);
    addLog("Fetched dashboard snapshot", { generatedAt: snap.generatedAt, activeCalls: snap.activeCalls });
  } catch (err) {
    showToast(`Snapshot failed: ${errorMessage(err)}`, "danger");
  }
}

function setSseUiState(status: "disconnected" | "connecting" | "connected"): void {
  state.sseConnected = status === "connected";
  const pill = byId("sseStatusPill");
  const btn = byId<HTMLButtonElement>("sseToggleBtn");

  if (status === "connected") {
    pill.className = "badge badge-green";
    pill.textContent = "SSE: Live Connected";
    btn.className = "btn btn-danger btn-sm";
    btn.textContent = "⏹ Disconnect SSE Stream";
  } else if (status === "connecting") {
    pill.className = "badge badge-amber";
    pill.textContent = "SSE: Connecting...";
    btn.className = "btn btn-secondary btn-sm";
    btn.textContent = "Cancel Connection";
  } else {
    pill.className = "badge";
    pill.textContent = "SSE: Disconnected";
    btn.className = "btn btn-sm";
    btn.textContent = "▶ Connect Live SSE Stream";
  }
}

function disconnectSseStream(): void {
  if (state.sseAbort) {
    state.sseAbort.abort();
    state.sseAbort = null;
  }
  setSseUiState("disconnected");
}

async function connectSseStream(): Promise<void> {
  if (!state.token) return;
  disconnectSseStream();

  const abort = new AbortController();
  state.sseAbort = abort;
  setSseUiState("connecting");

  try {
    const res = await fetch(`${backendUrl()}/api/dashboard/stream`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${state.token}`,
        Accept: "text/event-stream",
      },
      signal: abort.signal,
    });

    if (!res.ok || !res.body) {
      const errText = await res.text().catch(() => "");
      throw new Error(`SSE HTTP ${res.status}: ${errText || "Unable to open stream"}`);
    }

    setSseUiState("connected");
    addLog("Supervisor SSE stream opened");
    showToast("Connected to live Supervisor SSE wallboard");

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replaceAll("\r\n", "\n");

      let splitIdx = buffer.indexOf("\n\n");
      while (splitIdx !== -1) {
        const rawFrame = buffer.slice(0, splitIdx);
        buffer = buffer.slice(splitIdx + 2);
        processSseFrame(rawFrame);
        splitIdx = buffer.indexOf("\n\n");
      }
    }

    if (!abort.signal.aborted) {
      addLog("Supervisor SSE stream ended by server");
      showToast("SSE stream ended by server", "warn");
    }
  } catch (err) {
    if (!abort.signal.aborted) {
      addLog("Supervisor SSE stream error", { error: errorMessage(err) });
      showToast(`SSE error: ${errorMessage(err)}`, "danger");
    }
  } finally {
    if (state.sseAbort === abort) {
      state.sseAbort = null;
      setSseUiState("disconnected");
    }
  }
}

function processSseFrame(rawFrame: string): void {
  const lines = rawFrame.split("\n");
  let eventName = "message";
  const dataLines: string[] = [];

  for (const line of lines) {
    if (!line || line.startsWith(":")) {
      // Heartbeat comment frame
      continue;
    }
    if (line.startsWith("event:")) {
      eventName = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trim());
    }
  }

  if (dataLines.length === 0) return;
  const payloadText = dataLines.join("\n");

  try {
    if (eventName === "snapshot") {
      const snap = JSON.parse(payloadText) as DashboardSnapshotDto;
      renderWallboardSnapshot(snap);
    } else if (eventName === "alert") {
      const alert = JSON.parse(payloadText) as DashboardAlertDto;
      handleWallboardAlert(alert);
    }
  } catch (err) {
    addLog("Failed to parse SSE frame", { eventName, error: errorMessage(err) });
  }
}

function renderWallboardSnapshot(snap: DashboardSnapshotDto): void {
  state.latestSnapshot = snap;
  byId("wbGeneratedAt").textContent = `Updated: ${fmtTime(snap.generatedAt)}`;

  // KPIs
  const emgCard = byId("kpiEmergencyCard");
  emgCard.classList.toggle("breach", snap.queue.emergencySlaBreached);
  byId("kpiSlaBreachBadge").classList.toggle("hidden", !snap.queue.emergencySlaBreached);
  byId("kpiEmergencyVal").textContent = String(snap.queue.emergency);

  byId("kpiStandardVal").textContent = String(snap.queue.standard);
  byId("kpiWaitSub").textContent = `Avg wait ${snap.queue.averageWaitSec}s · Max ${snap.queue.longestWaitSec}s`;

  byId("kpiActiveVal").textContent = String(snap.activeCalls);
  byId("kpiAgentsOnlineSub").textContent =
    `On hold ${snap.onHold ?? 0} · Avail ${snap.agents.counts.AVAILABLE ?? 0} · Busy ${snap.agents.counts.BUSY ?? 0} · Wrap ${snap.agents.counts.WRAP_UP ?? 0}`;

  byId("kpiTodayTotalVal").textContent = String(snap.today.total);
  const avgHandle = snap.today.averageHandleSec !== null ? `${snap.today.averageHandleSec}s` : "—";
  byId("kpiTodaySub").textContent =
    `Aband ${snap.today.abandonedRatePct}% · Avg handle ${avgHandle} (End ${snap.today.ended} / Miss ${snap.today.missed} / Fail ${snap.today.failed})`;

  byId("kpiTicketsOpenVal").textContent = String(snap.tickets.open);
  byId("kpiTicketsSub").textContent = `${snap.tickets.overdue} overdue · ${snap.tickets.unassigned} unassigned`;

  // Live Queue Table
  const totalQueued = snap.queue.emergency + snap.queue.standard;
  byId("wbQueueCount").textContent = `${totalQueued} queued`;
  const qTbody = byId("wbQueueTbody");
  const isSupervisor = state.staff?.role === "SUPERVISOR";

  if (snap.queue.calls.length === 0) {
    qTbody.innerHTML = `<tr><td colspan="7" class="muted">Queue is empty.</td></tr>`;
  } else {
    qTbody.innerHTML = snap.queue.calls
      .map((c) => {
        const priCls = c.priority === "EMERGENCY" ? "badge badge-red badge-pulse" : "badge badge-blue";
        const cancelBtn = isSupervisor
          ? `<button type="button" class="btn btn-danger btn-sm" data-cancel-queued="${escapeHtml(c.uuid)}">Cancel Queued</button>`
          : `<span class="small muted">Supervisor only</span>`;
        return `<tr>
          <td class="mono" style="font-weight:700;">#${c.position}</td>
          <td class="mono">${escapeHtml(c.uuid)}</td>
          <td><span class="${priCls}">${escapeHtml(c.priority)}</span></td>
          <td>${escapeHtml(c.callReason)}</td>
          <td>${escapeHtml(c.callerType)}</td>
          <td class="mono">${escapeHtml(fmtDuration(c.waitSec))}</td>
          <td>${cancelBtn}</td>
        </tr>`;
      })
      .join("");
  }

  // Agent counts pills
  const countsEl = byId("wbAgentCounts");
  const statuses: AgentAvailability[] = ["AVAILABLE", "BUSY", "WRAP_UP", "AWAY", "OFFLINE"];
  countsEl.innerHTML = statuses
    .map((st) => `<span class="${badgeClassForAvail(st)}">${st}: ${snap.agents.counts[st] ?? 0}</span>`)
    .join("");

  // Live Agent Roster Grid
  const rosterGrid = byId("wbRosterGrid");
  if (snap.agents.roster.length === 0) {
    rosterGrid.innerHTML = `<div class="small muted">No active agents found.</div>`;
  } else {
    rosterGrid.innerHTML = snap.agents.roster
      .map((a) => {
        const isOffline = a.availability === "OFFLINE";
        return `<div class="roster-card">
          <div class="row" style="justify-content:space-between;">
            <div>
              <div style="font-weight:700;">${escapeHtml(a.fullName)}</div>
              <div class="small mono muted">${escapeHtml(a.employeeCode)} · ID #${a.id}</div>
            </div>
            <span class="${badgeClassForAvail(a.availability)}">${escapeHtml(a.availability)}</span>
          </div>
          <div class="small muted">Changed: <span class="mono">${escapeHtml(fmtTime(a.statusChangedAt))}</span></div>
          <div class="small">Call: <span class="mono">${a.currentCallUuid ? escapeHtml(a.currentCallUuid) : "—"}</span>${a.onHoldSince ? ` <span class="badge badge-amber">On hold ${escapeHtml(fmtDuration(Math.max(0, Math.floor((Date.now() - Date.parse(a.onHoldSince)) / 1000))))}</span>` : ""}</div>
          <div class="row" style="justify-content:flex-end;margin-top:auto;">
            <button type="button" class="btn btn-danger btn-sm" data-force-offline="${a.id}" data-agent-busy="${a.availability === "BUSY" ? "1" : "0"}" ${isOffline ? "disabled" : ""}>
              Force Offline
            </button>
          </div>
        </div>`;
      })
      .join("");
  }
}

function handleWallboardAlert(alert: DashboardAlertDto): void {
  state.alerts.unshift(alert);
  if (state.alerts.length > 50) state.alerts.pop();
  addLog("SSE Alert received", alert);

  const label = alert.kind === "FRAUD_REPORTED" ? "🚨 FRAUD REPORTED" : "🔒 VERIFICATION LOCKED (3x FAILED)";
  showToast(`${label} · Call ${alert.callUuid}`, "danger");
  renderAlertsFeed();
}

function renderAlertsFeed(): void {
  const feed = byId("wbAlertsFeed");
  if (state.alerts.length === 0) {
    feed.innerHTML = `<div class="small muted">Listening on SSE <code>event: alert</code> for <code>VERIFICATION_FAILED</code> (3rd lock) and <code>FRAUD_REPORTED</code>.</div>`;
    return;
  }
  feed.innerHTML = state.alerts
    .map((a) => {
      const title = a.kind === "FRAUD_REPORTED" ? "🚨 FRAUD_REPORTED" : "🔒 VERIFICATION_FAILED (Locked)";
      return `<div class="alert-item">
        <div class="row" style="justify-content:space-between;">
          <strong style="color:var(--danger);font-size:12.5px;">${escapeHtml(title)}</strong>
          <span class="small mono muted">${escapeHtml(fmtTime(a.at))}</span>
        </div>
        <div class="small">
          Call: <span class="mono">${escapeHtml(a.callUuid)}</span>
          ${a.agentId !== null ? ` · Agent #${a.agentId}` : ""}
        </div>
      </div>`;
    })
    .join("");
}

async function handleCancelQueuedCall(uuid: string): Promise<void> {
  try {
    await staffApi<CallDto>(`/api/calls/${encodeURIComponent(uuid)}/cancel-queued`, { method: "POST" });
    addLog("Supervisor cancelled queued call", { uuid });
    showToast(`Cancelled queued call ${uuid}`);
    if (!state.sseConnected) void fetchDashboardSnapshot();
  } catch (err) {
    showToast(`Cancel queued failed: ${errorMessage(err)}`, "danger");
  }
}

async function handleForceAgentOffline(agentId: number, isBusy: boolean): Promise<void> {
  let endActiveCall = false;
  if (isBusy) {
    const confirmed = window.confirm(
      `Agent #${agentId} is currently BUSY on a call. Force offline AND mark the active call as FAILED?`,
    );
    if (!confirmed) return;
    endActiveCall = true;
  }
  try {
    await staffApi<StaffDto>(`/api/staff/${agentId}/force-offline`, {
      method: "POST",
      body: { endActiveCall },
    });
    addLog("Forced agent offline", { agentId, endActiveCall });
    showToast(`Agent #${agentId} forced OFFLINE`);
    if (!state.sseConnected && state.activeTab === "wallboard") void fetchDashboardSnapshot();
    if (state.activeTab === "directory") void loadStaffDirectory();
  } catch (err) {
    showToast(`Force offline failed: ${errorMessage(err)}`, "danger");
  }
}

async function fetchCallbacks(): Promise<void> {
  const unhandledOnly = byId<HTMLInputElement>("cbUnhandledOnly").checked;
  const query = unhandledOnly ? "?handled=false&pageSize=30" : "?pageSize=30";
  const tbody = byId("wbCallbacksTbody");
  const canOpenTicket = state.staff?.role === "SUPERVISOR" || state.staff?.role === "AGENT";

  try {
    const res = await staffApi<PageDto<CallbackDto>>(`/api/dashboard/callbacks${query}`);
    if (res.items.length === 0) {
      tbody.innerHTML = `<tr><td colspan="8" class="muted">No missed or failed calls found for today.</td></tr>`;
      return;
    }

    tbody.innerHTML = res.items
      .map((cb) => {
        const ticketCell = cb.ticketNumber
          ? `<button type="button" class="btn btn-ghost btn-sm mono" data-jump-ticket="${escapeHtml(cb.ticketNumber)}">${escapeHtml(cb.ticketNumber)}</button>`
          : `<span class="badge badge-amber">Unhandled</span>`;
        const actionCell =
          !cb.ticketNumber && canOpenTicket
            ? `<button type="button" class="btn btn-sm" data-cb-open-ticket="${escapeHtml(cb.uuid)}" data-cb-reason="${escapeHtml(cb.callReason)}" data-cb-status="${escapeHtml(cb.status)}" data-cb-caller="${escapeHtml(cb.callerName ?? "")}" data-cb-phone="${escapeHtml(cb.callbackPhone ?? "")}">Open Ticket</button>`
            : `<span class="small muted">—</span>`;
        return `<tr>
          <td class="mono">${escapeHtml(cb.uuid)}</td>
          <td><span class="badge badge-red">${escapeHtml(cb.status)}</span></td>
          <td>${escapeHtml(cb.callReason)}</td>
          <td>${escapeHtml(cb.callerName ?? "Tamu")}</td>
          <td class="mono small">${escapeHtml(cb.callbackPhone ?? "—")}${cb.cif ? ` / ${escapeHtml(cb.cif)}` : ""}</td>
          <td class="mono small">${escapeHtml(fmtTime(cb.endedAt))}</td>
          <td>${ticketCell}</td>
          <td>${actionCell}</td>
        </tr>`;
      })
      .join("");
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="8" style="color:var(--red);">${escapeHtml(errorMessage(err))}</td></tr>`;
  }
}

function openCallbackTicketModal(info: { uuid: string; reason: CallReason; status: string; caller: string; phone: string }): void {
  const cat = categoryForCallReason(info.reason);
  const pri = defaultPriorityForCategory(cat);

  byId<HTMLInputElement>("cbTicketCallUuid").value = info.uuid;
  byId<HTMLSelectElement>("cbTicketCategory").value = cat;
  byId<HTMLSelectElement>("cbTicketPriority").value = pri;
  byId<HTMLInputElement>("cbTicketSubject").value = `Callback follow-up (${info.status} ${info.reason}) - ${info.caller || info.phone || info.uuid}`;
  byId<HTMLTextAreaElement>("cbTicketDescription").value =
    `Automated wallboard callback follow-up for ${info.status} call ${info.uuid}. Caller: ${info.caller || "Tamu"}, Phone: ${info.phone || "N/A"}.`;
  byId<HTMLInputElement>("cbTicketContactPhone").value = info.phone;

  byId("callbackTicketModal").classList.remove("hidden");
}

async function handleSubmitCallbackTicket(ev: Event): Promise<void> {
  ev.preventDefault();
  const callUuid = byId<HTMLInputElement>("cbTicketCallUuid").value.trim();
  const category = byId<HTMLSelectElement>("cbTicketCategory").value as TicketCategory;
  const priority = byId<HTMLSelectElement>("cbTicketPriority").value as TicketPriority;
  const subject = byId<HTMLInputElement>("cbTicketSubject").value.trim();
  const description = byId<HTMLTextAreaElement>("cbTicketDescription").value.trim();
  const contactPhone = byId<HTMLInputElement>("cbTicketContactPhone").value.trim();

  try {
    const created = await staffApi<StaffTicketDetailDto>("/api/tickets", {
      method: "POST",
      body: { callUuid, category, priority, subject, description, ...(contactPhone ? { contactPhone } : {}) },
    });
    byId("callbackTicketModal").classList.add("hidden");
    addLog("Callback ticket opened", { ticketNumber: created.ticketNumber, callUuid });
    showToast(`Opened callback ticket ${created.ticketNumber}`);
    void fetchCallbacks();
  } catch (err) {
    showToast(`Failed to open callback ticket: ${errorMessage(err)}`, "danger");
  }
}

// =============================================================================
// Tab 4: Calls & Staff Directory
// =============================================================================

async function loadCallsDirectory(): Promise<void> {
  const params = new URLSearchParams();
  params.set("pageSize", "40");
  const status = byId<HTMLSelectElement>("fltCallsStatus").value;
  const q = byId<HTMLInputElement>("fltCallsQ").value.trim();
  if (status) params.set("status", status);
  if (q) params.set("q", q);

  const tbody = byId("dirCallsTbody");
  try {
    const res = await staffApi<PageDto<CallDto>>(`/api/calls?${params.toString()}`);
    if (res.items.length === 0) {
      tbody.innerHTML = `<tr><td colspan="8" class="muted">No call sessions found.</td></tr>`;
      return;
    }
    tbody.innerHTML = res.items
      .map((c) => {
        const caller = c.customer
          ? `${c.customer.fullName} · ${c.customer.cif} (${c.callerType})`
          : c.guestName
            ? `${c.guestName} (${c.callerType})`
            : c.customerId
              ? `Cust #${c.customerId} (${c.callerType})`
              : c.callerType;
        return `<tr style="cursor:pointer;" data-inspect-call="${escapeHtml(c.uuid)}">
          <td class="mono" style="font-weight:600;">${escapeHtml(c.uuid)}</td>
          <td>${escapeHtml(caller)}</td>
          <td>${escapeHtml(c.callReason)}</td>
          <td><span class="${badgeClassForCallStatus(c.status)}">${escapeHtml(c.status)}</span></td>
          <td><span class="badge">${escapeHtml(c.verificationStatus)}</span></td>
          <td class="mono">${c.agentId !== null ? `#${c.agentId}` : "—"}</td>
          <td class="mono small">${fmtDuration(c.durationSec)} ${c.candidateType ? `· ${c.candidateType}` : ""}</td>
          <td class="mono small">${escapeHtml(fmtDateTime(c.queuedAt))}</td>
        </tr>`;
      })
      .join("");
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="8" style="color:var(--red);">${escapeHtml(errorMessage(err))}</td></tr>`;
  }
}

async function inspectCallFromDirectory(uuid: string): Promise<void> {
  byId("dirCallInspUuid").textContent = uuid;
  const metaEl = byId("dirCallInspMeta");
  const eventsEl = byId("dirCallInspEvents");
  metaEl.textContent = "Loading...";
  eventsEl.innerHTML = "";

  try {
    const [call, events] = await Promise.all([
      staffApi<CallDto>(`/api/calls/${encodeURIComponent(uuid)}`),
      staffApi<CallEventDto[]>(`/api/calls/${encodeURIComponent(uuid)}/events`),
    ]);
    metaEl.innerHTML = `
      <div class="row" style="margin-bottom:6px;">
        <span class="${badgeClassForCallStatus(call.status)}">${escapeHtml(call.status)}</span>
        <span class="badge">${escapeHtml(call.callReason)}</span>
        <span class="badge">${escapeHtml(call.verificationStatus)}</span>
        ${call.candidateType ? `<span class="badge badge-teal">${escapeHtml(call.candidateType)}</span>` : ""}
      </div>
      <div class="small">
        Caller: <strong>${escapeHtml(call.customer ? `${call.customer.fullName} (${call.customer.cif})` : (call.guestName ?? (call.customerId ? `Customer #${call.customerId}` : call.callerType)))}</strong>
        ${(call.customer?.phone ?? call.guestPhone) ? ` (${escapeHtml((call.customer?.phone ?? call.guestPhone)!)})` : ""} · Duration: <span class="mono">${fmtDuration(call.durationSec)}</span>
      </div>
      ${call.agentNotes ? `<div class="alert-box" style="margin-top:6px;"><strong>Notes:</strong> ${escapeHtml(call.agentNotes)}</div>` : ""}
    `;
    renderCallEventsInto(eventsEl, events);
  } catch (err) {
    metaEl.textContent = errorMessage(err);
  }
}

async function loadStaffDirectory(): Promise<void> {
  if (!state.staff || state.staff.role === "AGENT") return;
  const params = new URLSearchParams();
  params.set("pageSize", "50");
  const role = byId<HTMLSelectElement>("fltStaffRole").value;
  const q = byId<HTMLInputElement>("fltStaffQ").value.trim();
  if (role) params.set("role", role);
  if (q) params.set("q", q);

  const tbody = byId("dirStaffTbody");
  const isAdmin = state.staff.role === "ADMIN";
  const myId = state.staff.id;

  try {
    const res = await staffApi<PageDto<StaffDto>>(`/api/staff?${params.toString()}`);
    if (res.items.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" class="muted">No staff accounts found.</td></tr>`;
      return;
    }

    tbody.innerHTML = res.items
      .map((s) => {
        const availCell = s.agent
          ? `<span class="${badgeClassForAvail(s.agent.availability)}">${escapeHtml(s.agent.availability)}</span>`
          : `<span class="muted">—</span>`;
        const activeCell = s.isActive ? `<span class="badge badge-green">Active</span>` : `<span class="badge badge-red">Inactive</span>`;

        const actions: string[] = [];
        if (s.agent && s.agent.availability !== "OFFLINE") {
          actions.push(
            `<button type="button" class="btn btn-secondary btn-sm" data-force-offline="${s.id}" data-agent-busy="${s.agent.availability === "BUSY" ? "1" : "0"}">Force Offline</button>`,
          );
        }
        if (isAdmin && s.isActive && s.id !== myId) {
          actions.push(`<button type="button" class="btn btn-danger btn-sm" data-deactivate-staff="${s.id}">Deactivate</button>`);
        }

        return `<tr>
          <td class="mono">#${s.id}</td>
          <td>
            <div style="font-weight:600;">${escapeHtml(s.fullName)}</div>
            <div class="small muted mono">${escapeHtml(s.email)}</div>
          </td>
          <td><span class="badge">${escapeHtml(s.role)}</span></td>
          <td class="mono">${escapeHtml(s.agent?.employeeCode ?? "—")}</td>
          <td>${availCell}</td>
          <td>${activeCell}</td>
          <td><div class="row" style="gap:6px;">${actions.join("") || `<span class="small muted">—</span>`}</div></td>
        </tr>`;
      })
      .join("");
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="7" style="color:var(--red);">${escapeHtml(errorMessage(err))}</td></tr>`;
  }
}

async function handleCreateStaff(ev: Event): Promise<void> {
  ev.preventDefault();
  const fullName = byId<HTMLInputElement>("newStaffName").value.trim();
  const email = byId<HTMLInputElement>("newStaffEmail").value.trim();
  const password = byId<HTMLInputElement>("newStaffPassword").value;
  const role = byId<HTMLSelectElement>("newStaffRole").value as StaffRole;
  const fb = byId("createStaffFeedback");

  fb.classList.add("hidden");

  const body: { fullName: string; email: string; password: string; role: StaffRole } = {
    fullName,
    email,
    password,
    role,
  };

  try {
    const created = await staffApi<StaffDto>("/api/staff", { method: "POST", body });
    fb.className = "alert-box alert-success";
    fb.textContent = `Created staff #${created.id}: ${created.fullName} (${created.agent?.employeeCode ?? created.role})`;
    fb.classList.remove("hidden");

    byId<HTMLInputElement>("newStaffName").value = "";
    byId<HTMLInputElement>("newStaffEmail").value = "";
    addLog("Staff account created", { id: created.id, email: created.email, role: created.role });
    showToast(`Created ${created.role} account: ${created.email}`);
    void loadStaffDirectory();
  } catch (err) {
    fb.className = "alert-box alert-danger";
    fb.textContent = errorMessage(err);
    fb.classList.remove("hidden");
    showToast(errorMessage(err), "danger");
  }
}

async function handleDeactivateStaff(staffId: number): Promise<void> {
  if (!window.confirm(`Deactivate staff account #${staffId}? They will no longer be able to sign in.`)) return;
  try {
    await staffApi<StaffDto>(`/api/staff/${staffId}`, { method: "DELETE" });
    addLog("Staff deactivated", { staffId });
    showToast(`Staff #${staffId} deactivated`);
    void loadStaffDirectory();
  } catch (err) {
    showToast(`Deactivate failed: ${errorMessage(err)}`, "danger");
  }
}

// =============================================================================
// Tab 5: Call Recordings (SUPERVISOR + ADMIN list/detail/access log; SUPERVISOR-only player)
// =============================================================================

const RECORDINGS_PAGE_SIZE = 20;

function isPlaybackAllowed(): boolean {
  return state.staff?.role === "SUPERVISOR";
}

/** Stops the audio element and drops its token URL (a playback link is valid for one call, ~5 minutes). */
function stopRecordingPlayer(): void {
  const audio = byId<HTMLAudioElement>("recAudio");
  audio.pause();
  audio.removeAttribute("src");
  audio.load();
  byId("recPlayerWrap").classList.add("hidden");
  byId("recPlayerInfo").textContent = "";
}

async function loadRecordings(): Promise<void> {
  if (!state.staff || state.staff.role === "AGENT") return;
  const params = new URLSearchParams();
  params.set("page", String(state.recordingsPage));
  params.set("pageSize", String(RECORDINGS_PAGE_SIZE));
  const from = byId<HTMLInputElement>("fltRecFrom").value;
  const to = byId<HTMLInputElement>("fltRecTo").value;
  const agentId = byId<HTMLInputElement>("fltRecAgent").value.trim();
  // Date inputs are local days; send instants: [from 00:00, to 24:00) local time.
  if (from) params.set("from", new Date(`${from}T00:00:00`).toISOString());
  if (to) params.set("to", new Date(new Date(`${to}T00:00:00`).getTime() + 86_400_000).toISOString());
  if (agentId) params.set("agentId", agentId);
  if (byId<HTMLInputElement>("fltRecPurged").checked) params.set("includePurged", "true");

  const tbody = byId("recTbody");
  try {
    const res = await staffApi<PageDto<RecordingDto>>(`/api/recordings?${params.toString()}`);
    const pages = Math.max(1, Math.ceil(res.total / res.pageSize));
    byId("recCount").textContent = `${res.total} recording${res.total === 1 ? "" : "s"}`;
    byId("recPageInfo").textContent = `Page ${res.page} / ${pages}`;
    byId<HTMLButtonElement>("recPrevBtn").disabled = res.page <= 1;
    byId<HTMLButtonElement>("recNextBtn").disabled = res.page >= pages;
    if (res.items.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" class="muted">No recordings match. Recordings appear after a call with consent GIVEN ends.</td></tr>`;
      return;
    }
    tbody.innerHTML = res.items
      .map((r) => {
        const retention = r.purgedAt
          ? `<span class="badge badge-red" title="Deleted from storage ${escapeHtml(r.purgedAt)}">Purged</span>`
          : `<span class="small mono" title="Deleted after this instant (RECORDING_RETENTION_DAYS)">${escapeHtml(fmtDate(r.retainUntil))}</span>`;
        const selected = r.callUuid === state.selectedRecordingUuid ? ' class="row-selected"' : "";
        return `<tr${selected} style="cursor:pointer;" data-inspect-recording="${escapeHtml(r.callUuid)}">
          <td class="mono" style="font-weight:600;">${escapeHtml(r.callUuid)}</td>
          <td>${r.agentId !== null ? `${escapeHtml(r.agentName ?? "")} <span class="muted mono">#${r.agentId}</span>` : "—"}</td>
          <td>${escapeHtml(r.callReason)} <span class="badge">${escapeHtml(r.verificationStatus)}</span></td>
          <td class="mono small">${fmtDuration(r.durationSec)} · ${formatBytes(r.sizeBytes)}</td>
          <td class="mono small">${escapeHtml(fmtDateTime(r.startedAt))}</td>
          <td class="mono small">${escapeHtml(r.consentTextVersion)}</td>
          <td>${retention}</td>
        </tr>`;
      })
      .join("");
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="7" style="color:var(--red);">${escapeHtml(errorMessage(err))}</td></tr>`;
  }
}

function timelineBadgeClass(type: string): string {
  if (type.startsWith("RECORDING_")) return "badge badge-red";
  if (type.includes("FAILED") || type === "FRAUD_REPORTED" || type === "CARD_BLOCKED") return "badge badge-amber";
  if (type === "VERIFIED" || type === "ANSWERED") return "badge badge-green";
  return "badge badge-teal";
}

/** Signed offset from the recording start, e.g. -00:12 for events before it. */
function fmtOffset(sec: number): string {
  return sec < 0 ? `-${fmtDuration(-sec)}` : fmtDuration(sec);
}

async function inspectRecording(callUuid: string): Promise<void> {
  state.selectedRecordingUuid = callUuid;
  stopRecordingPlayer();
  document.querySelectorAll<HTMLTableRowElement>("#recTbody tr[data-inspect-recording]").forEach((tr) => {
    tr.classList.toggle("row-selected", tr.dataset.inspectRecording === callUuid);
  });
  byId("recInspUuid").textContent = callUuid;
  const metaEl = byId("recInspMeta");
  const timelineEl = byId("recInspTimeline");
  const accessEl = byId("recAccessTbody");
  const playBtn = byId<HTMLButtonElement>("recPlayBtn");
  metaEl.textContent = "Loading...";
  timelineEl.innerHTML = "";
  accessEl.innerHTML = `<tr><td colspan="4" class="muted">Loading...</td></tr>`;
  byId("recDetailBody").classList.remove("hidden");
  playBtn.classList.toggle("hidden", !isPlaybackAllowed());
  playBtn.disabled = true;

  const uuidPath = encodeURIComponent(callUuid);
  try {
    const detail = await staffApi<RecordingDetailDto>(`/api/calls/${uuidPath}/recording`);
    if (state.selectedRecordingUuid !== callUuid) return;
    const r = detail.recording;
    metaEl.innerHTML = `
      <div class="row" style="margin-bottom:8px;">
        <span class="badge">${escapeHtml(r.callReason)}</span>
        <span class="badge">${escapeHtml(r.verificationStatus)}</span>
        <span class="badge badge-teal">${escapeHtml(r.mimeType)}</span>
        ${r.purgedAt ? `<span class="badge badge-red">Purged ${escapeHtml(fmtDateTime(r.purgedAt))}</span>` : ""}
      </div>
      <div class="kv-grid">
        <div class="kv"><span class="k">Agent</span><span class="v">${r.agentId !== null ? `${escapeHtml(r.agentName ?? "")} #${r.agentId}` : "—"}</span></div>
        <div class="kv"><span class="k">Duration / size</span><span class="v mono">${fmtDuration(r.durationSec)} · ${formatBytes(r.sizeBytes)}</span></div>
        <div class="kv"><span class="k">Recorded</span><span class="v mono">${escapeHtml(fmtTime(r.startedAt))} → ${escapeHtml(fmtTime(r.stoppedAt))}</span></div>
        <div class="kv"><span class="k">Retain until</span><span class="v mono" title="${escapeHtml(r.retainUntil)}">${escapeHtml(fmtDate(r.retainUntil))}</span></div>
        <div class="kv"><span class="k">Consent</span><span class="v mono">${escapeHtml(detail.consent.textVersion)} · ${escapeHtml(fmtTime(detail.consent.decidedAt))}</span></div>
        <div class="kv"><span class="k">Consent text hash</span><span class="v mono small" title="${escapeHtml(detail.consent.textHash)}">${escapeHtml(detail.consent.textHash.slice(0, 16))}…</span></div>
      </div>`;
    timelineEl.innerHTML = detail.timeline.length
      ? detail.timeline
          .map((e) => {
            // Events inside the recording are seek points for the player (SUPERVISOR).
            const seekable = e.offsetSec >= 0 && e.offsetSec <= r.durationSec;
            return `<div class="timeline-item"${seekable ? ` data-seek="${escapeHtml(String(e.offsetSec))}" style="cursor:pointer;" title="Play from here"` : ""}>
              <div class="row" style="justify-content:space-between;">
                <div class="row" style="gap:6px;">
                  <span class="${timelineBadgeClass(e.type)}">${escapeHtml(e.type)}</span>
                  <span class="small muted">${escapeHtml(e.actorType)}</span>
                </div>
                <span class="small mono ${seekable ? "" : "muted"}">${fmtOffset(e.offsetSec)}</span>
              </div>
              ${e.detail ? `<div class="small mono" style="color:var(--ink-2);word-break:break-word;">${escapeHtml(e.detail)}</div>` : ""}
            </div>`;
          })
          .join("")
      : `<div class="small muted">No events.</div>`;
    playBtn.disabled = r.purgedAt !== null;
    playBtn.title = r.purgedAt ? "Purged at the end of its retention period (410)" : "GET /api/calls/:uuid/recording-url";
  } catch (err) {
    metaEl.textContent = errorMessage(err);
  }
  await loadRecordingAccess(callUuid);
}

async function loadRecordingAccess(callUuid: string): Promise<void> {
  const tbody = byId("recAccessTbody");
  try {
    const page = await staffApi<PageDto<RecordingAccessDto>>(`/api/calls/${encodeURIComponent(callUuid)}/recording/access?pageSize=50`);
    if (state.selectedRecordingUuid !== callUuid) return;
    tbody.innerHTML = page.items.length
      ? page.items
          .map(
            (a) => `<tr>
              <td><span class="badge ${a.action === "STREAMED" ? "badge-blue" : ""}">${escapeHtml(a.action)}</span></td>
              <td>${escapeHtml(a.staffName)} <span class="muted mono">#${a.staffId}</span></td>
              <td class="mono small" title="${escapeHtml(a.userAgent ?? "")}">${escapeHtml(a.clientIp ?? "—")}</td>
              <td class="mono small">${escapeHtml(fmtDateTime(a.createdAt))}</td>
            </tr>`,
          )
          .join("")
      : `<tr><td colspan="4" class="muted">Nobody has opened this recording yet.</td></tr>`;
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="4" style="color:var(--red);">${escapeHtml(errorMessage(err))}</td></tr>`;
  }
}

/** SUPERVISOR: audited playback link (RECORDING_ACCESS ISSUED), then the <audio> element streams it (STREAMED, Range). */
async function handlePlayRecording(seekSec?: number): Promise<void> {
  const callUuid = state.selectedRecordingUuid;
  if (!callUuid || !isPlaybackAllowed()) return;
  const audio = byId<HTMLAudioElement>("recAudio");
  const info = byId("recPlayerInfo");
  try {
    const link = await staffApi<{ url: string; expiresAt: string }>(`/api/calls/${encodeURIComponent(callUuid)}/recording-url`);
    if (state.selectedRecordingUuid !== callUuid) return;
    // `url` is relative to the backend (the token rides in ?token=, an <audio> element cannot send a header).
    audio.src = `${backendUrl()}${link.url}`;
    byId("recPlayerWrap").classList.remove("hidden");
    info.textContent = `Link valid until ${fmtTime(link.expiresAt)}. Every link and stream is written to the access log.`;
    addLog("Recording playback link issued", { callUuid, expiresAt: link.expiresAt });
    if (seekSec !== undefined) {
      const startAt: number = seekSec;
      audio.addEventListener(
        "loadedmetadata",
        () => {
          audio.currentTime = startAt;
        },
        { once: true },
      );
    }
    await audio.play().catch(() => undefined); // autoplay may be blocked: the controls are there
    void loadRecordingAccess(callUuid);
  } catch (err) {
    showToast(`Playback failed: ${errorMessage(err)}`, "danger");
    addLog("Recording playback failed", { callUuid, error: errorMessage(err) });
  }
}

// =============================================================================
// Event Wiring
// =============================================================================

function wireEvents(): void {
  // Login quick-fill buttons
  document.querySelectorAll<HTMLButtonElement>("[data-quick-login]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const email = btn.dataset.quickLogin ?? "";
      byId<HTMLInputElement>("loginEmail").value = email;
      const pwd = byId<HTMLInputElement>("loginPassword");
      if (!pwd.value) pwd.value = "DevPassword123!";
    });
  });

  byId("loginForm").addEventListener("submit", (e) => void handleLogin(e));
  byId("logoutBtn").addEventListener("click", () => handleLogout());

  // Sync ICE policy badge in stats when header select changes
  byId<HTMLSelectElement>("hdrIcePolicy").addEventListener("change", () => {
    byId("statPolicy").textContent = icePolicy();
    addLog("ICE transport policy updated", { iceTransportPolicy: icePolicy() });
  });

  // Tabs
  document.querySelectorAll<HTMLButtonElement>(".nav-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = btn.dataset.tab as TabId | undefined;
      if (tab) switchTab(tab);
    });
  });

  // Availability Bar
  document.querySelectorAll<HTMLButtonElement>("[data-set-avail]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const avail = btn.dataset.setAvail as ManualAgentAvailability | undefined;
      if (avail) void setMyAvailability(avail);
    });
  });
  byId("readyNowBtn").addEventListener("click", () => void setMyAvailability("AVAILABLE"));

  // Incoming Call Modal
  byId("incAnswerBtn").addEventListener("click", () => void handleAnswerIncoming());
  byId("incRejectBtn").addEventListener("click", () => void handleRejectIncoming());

  // Active Call Console
  byId("muteBtn").addEventListener("click", () => {
    if (!voice.microphoneActive) {
      void handleEnableMicrophone();
      return;
    }
    voice.toggleMute();
    updateMuteButtonUi();
  });
  byId("holdBtn").addEventListener("click", () => void handleToggleHold());
  byId("restartIceBtn").addEventListener("click", () => {
    void voice.restartIce().catch((err) => showToast(`ICE restart failed: ${errorMessage(err)}`, "danger"));
  });

  byId("rejoinVoiceBtn").addEventListener("click", () => void handleRejoinVoice());
  byId("endCallBtn").addEventListener("click", () => void handleEndCall());
  byId("clearEndedCallBtn").addEventListener("click", () => {
    state.activeCall = null;
    state.activeCustomer = null;
    state.activeContext = {};
    state.activeCards = [];
    resetRecordingUi();
    byId<HTMLTextAreaElement>("agentNotesInput").value = "";
    byId("cardBlockBanner").classList.add("hidden");
    renderActiveCallPanel();
  });

  byId("saveNotesBtn").addEventListener("click", () => void handleSaveNotes());
  byId("refreshCallEventsBtn").addEventListener("click", () => void refreshActiveCallEvents());
  byId("createTicketForm").addEventListener("submit", (e) => void handleCreateMiniTicket(e));

  // Auto-update default priority when ticket category changes
  byId<HTMLSelectElement>("ticketCategory").addEventListener("change", (ev) => {
    const cat = (ev.target as HTMLSelectElement).value as TicketCategory;
    byId<HTMLSelectElement>("ticketPriority").value = defaultPriorityForCategory(cat);
  });

  // Customer 360: Guest Verification + Cards + Fraud
  byId("fillSimCif03Btn").addEventListener("click", () => {
    byId<HTMLInputElement>("verifyPhone").value = "080000000003";
    byId<HTMLInputElement>("verifyBirthDate").value = "1995-04-12";
    byId<HTMLInputElement>("verifyMotherName").value = "Ibu Simulasi 3";
  });
  byId("verifyGuestForm").addEventListener("submit", (e) => void handleVerifyGuest(e));

  // Transaction check. Account numbers in the seed are random, so the demo button fills the card digits.
  document.querySelectorAll<HTMLInputElement>('input[name="txKeyKind"]').forEach((radio) => {
    radio.addEventListener("change", () => {
      byId<HTMLInputElement>("txKeyInput").value = "";
      renderTransactionKeyInput();
    });
  });
  byId("fillCard0003Btn").addEventListener("click", () => {
    document.querySelector<HTMLInputElement>('input[name="txKeyKind"][value="CARD"]')!.checked = true;
    renderTransactionKeyInput();
    byId<HTMLInputElement>("txKeyInput").value = "0003";
  });
  byId("txLookupForm").addEventListener("submit", (e) => void handleTransactionLookup(e));
  byId("txConfirmBtn").addEventListener("click", () => void handleTransactionDecision(true));
  byId("txRejectBtn").addEventListener("click", () => void handleTransactionDecision(false));
  byId("loadCardsBtn").addEventListener("click", () => void handleLoadCards());
  byId("fraudReportForm").addEventListener("submit", (e) => void handleReportFraud(e));

  // Delegated Block Card button clicks
  byId("cardsTbody").addEventListener("click", (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>("[data-block-card]");
    if (!btn) return;
    const cardId = Number(btn.dataset.blockCard);
    if (Number.isInteger(cardId) && cardId > 0) void handleBlockCard(cardId);
  });

  // Tab 2: Mini-Tickets Board
  byId("refreshTicketsBtn").addEventListener("click", () => void loadTickets());
  byId("applyTicketFiltersBtn").addEventListener("click", () => void loadTickets());
  byId("ticketsTbody").addEventListener("click", (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>("[data-view-ticket]");
    if (!btn) return;
    const no = btn.dataset.viewTicket;
    if (no) void inspectTicket(no);
  });
  byId("assignToMeBtn").addEventListener("click", () => {
    if (state.staff) byId<HTMLInputElement>("updTicketAssign").value = String(state.staff.id);
  });
  byId("updateTicketForm").addEventListener("submit", (e) => void handleUpdateTicket(e));
  byId("addTicketNoteForm").addEventListener("submit", (e) => void handleAddTicketNote(e));

  // Global delegated "Inspect Ticket" jump buttons (from Softphone feedback or Callbacks table)
  document.addEventListener("click", (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>("[data-jump-ticket]");
    if (!btn) return;
    const ticketNo = btn.dataset.jumpTicket;
    if (!ticketNo) return;
    switchTab("tickets");
    void inspectTicket(ticketNo);
  });

  // Tab 3: Supervisor Wallboard (SSE)
  byId("sseToggleBtn").addEventListener("click", () => {
    if (state.sseAbort) disconnectSseStream();
    else void connectSseStream();
  });
  byId("wbFetchOnceBtn").addEventListener("click", () => void fetchDashboardSnapshot());
  byId("clearAlertsBtn").addEventListener("click", () => {
    state.alerts = [];
    renderAlertsFeed();
  });
  byId("wbQueueTbody").addEventListener("click", (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>("[data-cancel-queued]");
    if (!btn) return;
    const uuid = btn.dataset.cancelQueued;
    if (uuid) void handleCancelQueuedCall(uuid);
  });
  byId("wbRosterGrid").addEventListener("click", (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>("[data-force-offline]");
    if (!btn) return;
    const id = Number(btn.dataset.forceOffline);
    const isBusy = btn.dataset.agentBusy === "1";
    if (Number.isInteger(id) && id > 0) void handleForceAgentOffline(id, isBusy);
  });

  byId("refreshCallbacksBtn").addEventListener("click", () => void fetchCallbacks());
  byId("cbUnhandledOnly").addEventListener("change", () => void fetchCallbacks());
  byId("wbCallbacksTbody").addEventListener("click", (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>("[data-cb-open-ticket]");
    if (!btn) return;
    openCallbackTicketModal({
      uuid: btn.dataset.cbOpenTicket ?? "",
      reason: (btn.dataset.cbReason as CallReason) ?? "GENERAL",
      status: btn.dataset.cbStatus ?? "MISSED",
      caller: btn.dataset.cbCaller ?? "",
      phone: btn.dataset.cbPhone ?? "",
    });
  });

  byId("cbModalCloseBtn").addEventListener("click", () => byId("callbackTicketModal").classList.add("hidden"));
  byId("cbModalCancelBtn").addEventListener("click", () => byId("callbackTicketModal").classList.add("hidden"));
  byId("cbTicketForm").addEventListener("submit", (e) => void handleSubmitCallbackTicket(e));

  // Tab 4: Calls & Staff Directory
  byId("refreshCallsBtn").addEventListener("click", () => void loadCallsDirectory());
  byId("fltCallsStatus").addEventListener("change", () => void loadCallsDirectory());
  byId("dirCallsTbody").addEventListener("click", (ev) => {
    const row = (ev.target as HTMLElement).closest<HTMLTableRowElement>("[data-inspect-call]");
    if (!row) return;
    const uuid = row.dataset.inspectCall;
    if (uuid) void inspectCallFromDirectory(uuid);
  });

  byId("refreshStaffBtn").addEventListener("click", () => void loadStaffDirectory());
  byId("fltStaffRole").addEventListener("change", () => void loadStaffDirectory());
  byId("dirStaffTbody").addEventListener("click", (ev) => {
    const forceBtn = (ev.target as HTMLElement).closest<HTMLButtonElement>("[data-force-offline]");
    if (forceBtn) {
      const id = Number(forceBtn.dataset.forceOffline);
      const isBusy = forceBtn.dataset.agentBusy === "1";
      if (Number.isInteger(id) && id > 0) void handleForceAgentOffline(id, isBusy);
      return;
    }
    const deactBtn = (ev.target as HTMLElement).closest<HTMLButtonElement>("[data-deactivate-staff]");
    if (deactBtn) {
      const id = Number(deactBtn.dataset.deactivateStaff);
      if (Number.isInteger(id) && id > 0) void handleDeactivateStaff(id);
    }
  });

  // Tab 5: Call Recordings
  const reloadRecordingsFromFirstPage = () => {
    state.recordingsPage = 1;
    void loadRecordings();
  };
  byId("refreshRecordingsBtn").addEventListener("click", reloadRecordingsFromFirstPage);
  byId("fltRecPurged").addEventListener("change", reloadRecordingsFromFirstPage);
  byId("recPrevBtn").addEventListener("click", () => {
    state.recordingsPage = Math.max(1, state.recordingsPage - 1);
    void loadRecordings();
  });
  byId("recNextBtn").addEventListener("click", () => {
    state.recordingsPage += 1;
    void loadRecordings();
  });
  byId("recTbody").addEventListener("click", (ev) => {
    const row = (ev.target as HTMLElement).closest<HTMLTableRowElement>("[data-inspect-recording]");
    const uuid = row?.dataset.inspectRecording;
    if (uuid) void inspectRecording(uuid);
  });
  byId("recPlayBtn").addEventListener("click", () => void handlePlayRecording());
  byId("recRefreshAccessBtn").addEventListener("click", () => {
    if (state.selectedRecordingUuid) void loadRecordingAccess(state.selectedRecordingUuid);
  });
  byId("recInspTimeline").addEventListener("click", (ev) => {
    const item = (ev.target as HTMLElement).closest<HTMLElement>("[data-seek]");
    if (!item || !isPlaybackAllowed() || byId<HTMLButtonElement>("recPlayBtn").disabled) return;
    const sec = Number(item.dataset.seek);
    const audio = byId<HTMLAudioElement>("recAudio");
    if (audio.getAttribute("src")) {
      audio.currentTime = sec;
      void audio.play().catch(() => undefined);
    } else {
      void handlePlayRecording(sec);
    }
  });
  const recAudio = byId<HTMLAudioElement>("recAudio");
  recAudio.addEventListener("playing", () => {
    if (state.selectedRecordingUuid) void loadRecordingAccess(state.selectedRecordingUuid);
  });
  recAudio.addEventListener("error", () => {
    if (!recAudio.getAttribute("src")) return;
    // 401: the ~5 min link expired; 410: purged meanwhile. A new link is one click away.
    byId("recPlayerInfo").textContent = "The audio could not be loaded (link expired or recording purged). Click Play to get a new link.";
    recAudio.removeAttribute("src");
  });

  // Admin Create Staff: only agents get a (generated) employee code
  const roleSel = byId<HTMLSelectElement>("newStaffRole");
  const syncEmpCodeVisibility = () => {
    byId("newStaffEmpCodeHint").classList.toggle("hidden", roleSel.value !== "AGENT");
  };
  roleSel.addEventListener("change", syncEmpCodeVisibility);
  syncEmpCodeVisibility();
  byId("createStaffForm").addEventListener("submit", (e) => void handleCreateStaff(e));

  // Bottom Collapsible Realtime Event Log
  byId("logDrawerBar").addEventListener("click", (ev) => {
    if ((ev.target as HTMLElement).closest("#clearLogBtn")) return;
    state.logOpen = !state.logOpen;
    byId("logDrawerBody").classList.toggle("hidden", !state.logOpen);
    byId("logDrawerChevron").textContent = state.logOpen ? "▾" : "▸";
  });
  byId("clearLogBtn").addEventListener("click", () => {
    byId("eventLogBox").textContent = "";
    state.logCount = 0;
    byId("logCountBadge").textContent = "0";
  });
}

wireEvents();
addLog("wondr Care Full Agents Workspace initialized");
void restoreStaffSession();
