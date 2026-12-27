// Full Client (wondr by BNI Mobile App) interactive mockup for wondr Care (Phase 1 + Phase 1.5).
// Talks directly to CS Backend (:3000), Core-Sim (:4000), and mediasoup SFU + coturn via /ws/signaling.
import { io, type Socket } from "socket.io-client";
import {
  apiFetch,
  byId,
  emitAck,
  escapeHtml,
  fmtDateTime,
  fmtDuration,
  fmtTime,
  HoldMusicPlayer,
  MicrophoneError,
  VoiceEngine,
  type MicState,
  type RealtimeSession,
  type VoiceStats,
} from "./shared/api";
import { browserLocate, makeLocationSharer, type ShareTarget } from "./location-share";

// =============================================================================
// DTO Types (matching src/controllers/{auth,call,ticket}.dto.ts & core-sim/app.ts)
// =============================================================================

type CallReason = "GENERAL" | "LOGIN_ISSUE" | "BLOCK_CARD" | "FRAUD_REPORT" | "FAILED_TRANSACTION";
type CallStatus = "QUEUED" | "RINGING" | "ONGOING" | "ENDED" | "MISSED" | "CANCELLED" | "FAILED";
type VerificationStatus = "LOGGED_IN" | "UNVERIFIED" | "VERIFIED" | "FAILED";
type TicketStatus = "CREATED" | "IN_PROGRESS" | "WAITING_CUSTOMER" | "COMPLETED" | "CANCELLED";
type TicketCategory = "LOGIN_ISSUE" | "CARD_REPLACEMENT" | "FRAUD_INVESTIGATION" | "TRANSACTION_DISPUTE" | "GENERAL";

type BackendEnvelope<T> = {
  success: true;
  data: T;
  server_time: string;
};

type WondrTokenResponse = {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
};

type WondrJwtClaims = {
  sub: string;
  cif: string;
  name: string;
  phone: string;
  device_id: string;
  exp?: number;
};

type GuestSessionResponse = {
  token: string;
  tokenType: "Bearer";
  expiresAt: string;
  callUuid: string;
};

type CallerCallResponse = {
  uuid: string;
  status: CallStatus;
  callReason: CallReason;
  verificationStatus: VerificationStatus;
  queuedAt: string;
  answeredAt: string | null;
  endedAt: string | null;
  onHoldSince: string | null;
};

type StartCallResponse = CallerCallResponse & {
  session: RealtimeSession;
};

type RejoinSessionResponse = {
  call: CallerCallResponse;
  session: RealtimeSession;
};

type QueuePositionResponse = {
  status: CallStatus;
  position: number | null;
};

type CustomerTicketResponse = {
  ticketNumber: string;
  subject: string;
  category: TicketCategory;
  status: TicketStatus;
  stage: 1 | 2 | 3;
  stageLabel: "Dibuat" | "Diproses" | "Selesai" | "Dibatalkan";
  needsAction: boolean;
  slaDueAt: string | null;
  resolutionNotes: string | null;
  createdAt: string;
  updatedAt: string;
};

type CustomerTicketEventResponse = {
  type: string;
  status: TicketStatus | null;
  message: string | null;
  time: string;
  fromBank: boolean;
};

type CustomerTicketDetailResponse = CustomerTicketResponse & {
  events: CustomerTicketEventResponse[];
};

type PageResponse<T> = {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
};

type ConsentPromptEvent = {
  textVersion: string;
  textBody: string;
  textHash: string;
  nonce: string;
};

type CardBlockedEvent = {
  maskedNumber: string;
  blockRef: string;
  blockedAt: string;
};

type TicketCreatedEvent = {
  ticketNumber: string;
  subject: string;
};

type PeerConnectionEvent = {
  role: "CALLER" | "AGENT";
  signaling: "CONNECTED" | "DISCONNECTED";
  media: "UNKNOWN" | "CONNECTED" | "DISCONNECTED";
};

/** `recording_state`: on join while ONGOING and after RECORDING_STARTED / RECORDING_STOPPED (docs/realtime-api.md). */
type RecordingStateEvent = { active: true; startedAt: string } | { active: false };

/** `hold_state`: drives local hold music + mic pause on the caller client. */
type HoldStateEvent = { onHold: true; since: string } | { onHold: false };

// =============================================================================
// Constants & Labels
// =============================================================================

const STORAGE_KEYS = {
  deviceId: "wondr_mock_client_device_id",
  backendUrl: "wondr_mock_backend_url",
  coreUrl: "wondr_mock_core_url",
  icePolicy: "wondr_mock_ice_policy",
  callTokens: "wondr_mock_call_tokens",
  /** uuid of the call this browser is in, so a reload can rejoin it with the remembered call token. */
  activeCall: "wondr_mock_client_active_call",
} as const;

const CALL_REASON_LABELS: Record<CallReason, string> = {
  BLOCK_CARD: "Blokir Kartu (Darurat)",
  FRAUD_REPORT: "Lapor Penipuan (Darurat)",
  FAILED_TRANSACTION: "Gagal Transaksi (Darurat)",
  LOGIN_ISSUE: "Kendala Login wondr",
  GENERAL: "Pertanyaan Umum",
};

const TICKET_CATEGORY_LABELS: Record<TicketCategory, string> = {
  LOGIN_ISSUE: "Kendala Login",
  CARD_REPLACEMENT: "Penggantian Kartu",
  FRAUD_INVESTIGATION: "Investigasi Fraud",
  TRANSACTION_DISPUTE: "Sengketa Transaksi",
  GENERAL: "Umum",
};

const CONTEXT_PRESETS: Record<string, { txRef: string; txType: string; txStatus: string; cardLast4: string }> = {
  qris: { txRef: "TRX-99812", txType: "QRIS", txStatus: "PENDING", cardLast4: "0003" },
  card: { txRef: "", txType: "DEBIT_CARD", txStatus: "LOST", cardLast4: "0003" },
  transfer: { txRef: "TRX-77401", txType: "BI_FAST", txStatus: "FAILED", cardLast4: "" },
};

function isPriorityReason(reason: CallReason): boolean {
  return reason === "BLOCK_CARD" || reason === "FRAUD_REPORT" || reason === "FAILED_TRANSACTION";
}

function isFinalStatus(status: CallStatus): boolean {
  return status === "ENDED" || status === "MISSED" || status === "CANCELLED" || status === "FAILED";
}

function isActiveStatus(status: CallStatus): boolean {
  return status === "QUEUED" || status === "RINGING" || status === "ONGOING";
}

// =============================================================================
// Application State
// =============================================================================

type AuthMode = "GUEST" | "AUTH";
type ActiveTab = "CALL" | "TICKETS" | "HISTORY";

type WondrSessionState = {
  accessToken: string;
  refreshToken: string;
  expiresAtIso: string;
  claims: WondrJwtClaims;
};

const state: {
  deviceId: string;
  authMode: AuthMode;
  activeTab: ActiveTab;
  wondr: WondrSessionState | null;
  guest: { token: string; callUuid: string } | null;
  activeCall: CallerCallResponse | null;
  activeSession: RealtimeSession | null;
  queuePosition: number | null;
  conflictCallUuid: string | null;
  consentPrompt: ConsentPromptEvent | null;
  consentDecision: "GIVEN" | "DECLINED" | null;
  /** Last `recording_state` (drives the REC pill: the SFU is really recording, not just consent). */
  recording: RecordingStateEvent;
  /** Last `hold_state` of the active call. */
  hold: HoldStateEvent;
  cardBlocks: CardBlockedEvent[];
  ticketsCreated: TicketCreatedEvent[];
  callbackTicket: CustomerTicketDetailResponse | null;
  lastStats: VoiceStats | null;
  mediaState: "IDLE" | "CONNECTING" | "CONNECTED" | "RECONNECTING";
  micState: MicState;
  peerConn: PeerConnectionEvent | null;
  elapsedSec: number;
  ongoingStartedMs: number | null;
  timerHandle: ReturnType<typeof setInterval> | null;
  wrapUpSocket: Socket | null;
  myTickets: CustomerTicketResponse[];
  selectedTicketNo: string | null;
  selectedTicketDetail: CustomerTicketDetailResponse | null;
  guestLookupDetail: CustomerTicketDetailResponse | null;
  myCalls: CallerCallResponse[];
  unreadTicketNotifs: number;
  logCount: number;
} = {
  deviceId: "",
  authMode: "GUEST",
  activeTab: "CALL",
  wondr: null,
  guest: null,
  activeCall: null,
  activeSession: null,
  queuePosition: null,
  conflictCallUuid: null,
  consentPrompt: null,
  consentDecision: null,
  recording: { active: false },
  hold: { onHold: false },
  cardBlocks: [],
  ticketsCreated: [],
  callbackTicket: null,
  lastStats: null,
  mediaState: "IDLE",
  micState: "IDLE",
  peerConn: null,
  elapsedSec: 0,
  ongoingStartedMs: null,
  timerHandle: null,
  wrapUpSocket: null,
  myTickets: [],
  selectedTicketNo: null,
  selectedTicketDetail: null,
  guestLookupDetail: null,
  myCalls: [],
  unreadTicketNotifs: 0,
  logCount: 0,
};

// =============================================================================
// Utilities: Storage, Logging, Toasts, JWT, API Wrappers
// =============================================================================

function generateDeviceId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `wondr-ios-${hex}`;
}

function loadOrCreateDeviceId(): string {
  const existing = localStorage.getItem(STORAGE_KEYS.deviceId);
  if (existing && existing.trim().length > 0) return existing.trim();
  const id = generateDeviceId();
  localStorage.setItem(STORAGE_KEYS.deviceId, id);
  return id;
}

function rememberCallToken(callUuid: string, callToken: string): void {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.callTokens);
    const map: Record<string, string> = raw ? (JSON.parse(raw) as Record<string, string>) : {};
    map[callUuid] = callToken;
    const keys = Object.keys(map);
    if (keys.length > 10) {
      for (const oldKey of keys.slice(0, keys.length - 10)) delete map[oldKey];
    }
    localStorage.setItem(STORAGE_KEYS.callTokens, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
}

function rememberActiveCall(callUuid: string): void {
  try {
    localStorage.setItem(STORAGE_KEYS.activeCall, callUuid);
  } catch {
    // storage blocked: a reload simply won't resume
  }
}

function forgetActiveCall(callUuid?: string): void {
  try {
    if (callUuid === undefined || localStorage.getItem(STORAGE_KEYS.activeCall) === callUuid) {
      localStorage.removeItem(STORAGE_KEYS.activeCall);
    }
  } catch {
    // ignore
  }
}

function getRememberedActiveCall(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEYS.activeCall);
  } catch {
    return null;
  }
}

function getRememberedCallToken(callUuid: string): string | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.callTokens);
    if (!raw) return null;
    const map = JSON.parse(raw) as Record<string, string>;
    return map[callUuid] ?? null;
  } catch {
    return null;
  }
}

function defaultOrigin(): string {
  return typeof location !== "undefined" && location.origin && location.origin !== "null" ? location.origin : "http://localhost:3000";
}

function isRemoteHost(): boolean {
  return typeof location !== "undefined" && location.hostname !== "localhost" && location.hostname !== "127.0.0.1";
}

function getBackendUrl(): string {
  return byId<HTMLInputElement>("backendUrl").value.trim().replace(/\/+$/, "") || defaultOrigin();
}

function getCoreUrl(): string {
  return byId<HTMLInputElement>("coreUrl").value.trim().replace(/\/+$/, "") || defaultOrigin();
}

function getIcePolicy(): RTCIceTransportPolicy {
  const v = byId<HTMLSelectElement>("icePolicy").value;
  return v === "relay" ? "relay" : "all";
}

function decodeJwtPayload<T>(token: string): T {
  const parts = token.split(".");
  const seg = parts[1];
  if (!seg) throw new Error("Invalid JWT format");
  const base64 = seg.replaceAll("-", "+").replaceAll("_", "/").padEnd(Math.ceil(seg.length / 4) * 4, "=");
  const binary = atob(base64);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  const json = new TextDecoder().decode(bytes);
  return JSON.parse(json) as T;
}

function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

function logEvent(message: string, detail?: unknown): void {
  state.logCount += 1;
  byId("logCountBadge").textContent = String(state.logCount);
  const box = byId("telemetryLog");
  const ts = new Date().toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const suffix = detail !== undefined ? ` ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : "";
  box.textContent += `[${ts}] ${message}${suffix}\n`;
  box.scrollTop = box.scrollHeight;
}

function setSocketStatus(label: string, variant: "idle" | "ok" | "warn" | "err" = "idle"): void {
  const el = byId("socketStatusPill");
  el.textContent = `Socket: ${label}`;
  el.className = "badge";
  if (variant === "ok") el.classList.add("badge-green");
  else if (variant === "warn") el.classList.add("badge-amber");
  else if (variant === "err") el.classList.add("badge-red");
}

function toast(message: string, kind: "info" | "warn" | "danger" = "info"): void {
  const stack = byId("toastStack");
  const el = document.createElement("div");
  el.className = `toast${kind === "danger" ? " toast-danger" : kind === "warn" ? " toast-warn" : ""}`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

async function copyText(text: string, label: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${label} disalin: ${text}`);
  } catch {
    toast(`${label}: ${text}`);
  }
}

async function backendFetch<T>(
  path: string,
  opts: { method?: string; token?: string; body?: unknown } = {},
): Promise<T> {
  const url = `${getBackendUrl()}${path}`;
  logEvent(`HTTP ${opts.method ?? "GET"} ${path}`);
  const env = await apiFetch<BackendEnvelope<T>>(url, opts);
  return env.data;
}

function getActiveCallAuthToken(): string | undefined {
  if (state.activeSession?.callToken) return state.activeSession.callToken;
  if (state.authMode === "AUTH" && state.wondr) return state.wondr.accessToken;
  if (state.guest) return state.guest.token;
  return undefined;
}

function getKnownCallerPhone(): string | null {
  if (state.authMode === "AUTH" && state.wondr?.claims.phone) return state.wondr.claims.phone;
  return null;
}

// =============================================================================
// Caller location ("Bagikan lokasi"): see location-share.ts. Coordinates are never passed to logEvent.
// =============================================================================

function currentShareTarget(): ShareTarget | null {
  const call = state.activeCall;
  const token = getActiveCallAuthToken();
  return call && token && !isFinalStatus(call.status) ? { uuid: call.uuid, token } : null;
}

const locationSharer = makeLocationSharer({
  locate: browserLocate,
  currentCall: currentShareTarget,
  send: async (target, position) => {
    await backendFetch(`/api/calls/${encodeURIComponent(target.uuid)}/location`, {
      method: "POST",
      token: target.token,
      body: position,
    });
    renderShareLocationButtons(target.uuid);
  },
  notify: (message, kind) => toast(message, kind),
});

function renderShareLocationButtons(sharedUuid?: string): void {
  const uuid = state.activeCall?.uuid;
  const shared = uuid !== undefined && (uuid === sharedUuid || locationSharer.sharedWith(uuid));
  document.querySelectorAll<HTMLButtonElement>("[data-share-location]").forEach((b) => {
    b.textContent = shared ? "📍 Perbarui lokasi" : "📍 Bagikan lokasi";
  });
}

// =============================================================================
// VoiceEngine Instance (mediasoup-client + Socket.IO)
// =============================================================================

const holdMusic = new HoldMusicPlayer();
let holdUiTimer: ReturnType<typeof setInterval> | null = null;
let holdGraceTimer: ReturnType<typeof setTimeout> | null = null;

function clearHoldGraceTimer(): void {
  if (holdGraceTimer) {
    clearTimeout(holdGraceTimer);
    holdGraceTimer = null;
  }
}

function applyHoldState(hold: HoldStateEvent): void {
  state.hold = hold;
  if (holdUiTimer) {
    clearInterval(holdUiTimer);
    holdUiTimer = null;
  }
  const banner = byId("holdBanner");
  const timerEl = byId("holdTimer");
  const ongoing = state.activeCall?.status === "ONGOING";
  if (ongoing && hold.onHold) {
    voice.setHoldMuted(true);
    holdMusic.start();
    const sinceMs = Date.parse(hold.since);
    const tick = () => {
      const sec = Number.isNaN(sinceMs) ? 0 : Math.max(0, Math.floor((Date.now() - sinceMs) / 1000));
      timerEl.textContent = fmtDuration(sec);
    };
    banner.classList.remove("hidden");
    tick();
    holdUiTimer = setInterval(tick, 1000);
  } else {
    holdMusic.stop();
    voice.setHoldMuted(false);
    banner.classList.add("hidden");
  }
}

const voice = new VoiceEngine({
  onLog: (msg, detail) => logEvent(`[Voice] ${msg}`, detail),
  onLevels: (localPct, remotePct) => {
    byId("localMeter").style.width = `${localPct}%`;
    byId("remoteMeter").style.width = `${remotePct}%`;
    byId("localLevelPct").textContent = `${localPct}%`;
    byId("remoteLevelPct").textContent = `${remotePct}%`;
  },
  onMediaState: (mediaState) => {
    state.mediaState = mediaState;
    renderWebRtcPills();
  },
  onStats: (stats) => {
    state.lastStats = stats;
    renderWebRtcPills();
  },
  onMicState: (micState) => {
    state.micState = micState;
    updateMuteButton();
  },
});

// =============================================================================
// Rendering Helpers
// =============================================================================

function renderIdentityHeader(): void {
  const pill = byId("identityPill");
  if (state.authMode === "AUTH" && state.wondr) {
    const { name, cif } = state.wondr.claims;
    pill.innerHTML = `${escapeHtml(name)}<small>CIF: ${escapeHtml(cif)}</small>`;
  } else if (state.authMode === "AUTH") {
    pill.innerHTML = `Wondr Auth<small>Belum Login</small>`;
  } else {
    pill.innerHTML = `Guest Mode<small>Tanpa Login</small>`;
  }

  byId("btnModeGuest").classList.toggle("active", state.authMode === "GUEST");
  byId("btnModeAuth").classList.toggle("active", state.authMode === "AUTH");
}

function renderPriorityHints(): void {
  const aReason = byId<HTMLSelectElement>("authReason").value as CallReason;
  byId("authPriorityHint").classList.toggle("hidden", !isPriorityReason(aReason));
}

function renderAuthPanels(): void {
  const isAuth = state.authMode === "AUTH";
  const isLoggedIn = isAuth && state.wondr !== null;

  byId("guestCallSection").classList.toggle("hidden", isAuth);
  byId("authCallSection").classList.toggle("hidden", !isAuth);
  byId("wondrLoginCard").classList.toggle("hidden", !isAuth || isLoggedIn);
  byId("wondrDialerSection").classList.toggle("hidden", !isLoggedIn);

  if (state.wondr) {
    byId("authCustomerName").textContent = state.wondr.claims.name;
    byId("authCustomerCif").textContent = state.wondr.claims.cif;
    byId("authCustomerPhone").textContent = state.wondr.claims.phone;
    byId("authTokenExp").textContent = fmtTime(state.wondr.expiresAtIso);
  }

  // Tab 2: Tickets layout (Auth vs Guest)
  byId("myTicketsSection").classList.toggle("hidden", !isLoggedIn);
  const lookupPrimary = byId("guestLookupPrimary");
  const lookupCollapse = byId<HTMLDetailsElement>("guestLookupCollapse");
  const lookupSlot = byId("guestLookupCollapseSlot");
  const panelTickets = byId("panelTickets");

  if (isLoggedIn) {
    lookupCollapse.classList.remove("hidden");
    if (lookupPrimary.parentElement !== lookupSlot) {
      lookupSlot.appendChild(lookupPrimary);
    }
  } else {
    lookupCollapse.classList.add("hidden");
    if (lookupPrimary.parentElement !== panelTickets) {
      panelTickets.appendChild(lookupPrimary);
    }
  }

  // Tab 3: History layout (Auth vs Guest)
  byId("historyAuthSection").classList.toggle("hidden", !isLoggedIn);
  byId("historyGuestPrompt").classList.toggle("hidden", isLoggedIn);

  renderIdentityHeader();
  renderPriorityHints();
}

function renderTabs(): void {
  byId("panelCall").classList.toggle("hidden", state.activeTab !== "CALL");
  byId("panelTickets").classList.toggle("hidden", state.activeTab !== "TICKETS");
  byId("panelHistory").classList.toggle("hidden", state.activeTab !== "HISTORY");

  byId("navCall").classList.toggle("active", state.activeTab === "CALL");
  byId("navTickets").classList.toggle("active", state.activeTab === "TICKETS");
  byId("navHistory").classList.toggle("active", state.activeTab === "HISTORY");

  renderActiveCallBanner();
  renderTicketBadge();
}

function renderTicketBadge(): void {
  const needsActionCount = state.wondr ? state.myTickets.filter((t) => t.needsAction).length : 0;
  const total = needsActionCount + state.unreadTicketNotifs;
  const badge = byId("navTicketsBadge");
  if (total > 0) {
    badge.textContent = String(total);
    badge.classList.remove("hidden");
  } else {
    badge.classList.add("hidden");
  }
}

function renderActiveCallBanner(): void {
  const banner = byId("activeCallBanner");
  const call = state.activeCall;
  if (!call || !isActiveStatus(call.status) || state.activeTab === "CALL") {
    banner.classList.add("hidden");
    return;
  }
  banner.classList.remove("hidden");
  const label =
    call.status === "ONGOING"
      ? `📞 Panggilan aktif · ${fmtDuration(state.elapsedSec)}`
      : call.status === "RINGING"
        ? "📞 Menghubungkan ke Agen..."
        : `📞 Dalam antrean${state.queuePosition ? ` ke-${state.queuePosition}` : "..."}`;
  byId("activeCallBannerText").textContent = label;
}

function verificationBadgeClass(v: VerificationStatus): string {
  switch (v) {
    case "LOGGED_IN":
      return "badge badge-teal";
    case "VERIFIED":
      return "badge badge-green";
    case "UNVERIFIED":
      return "badge badge-amber";
    case "FAILED":
      return "badge badge-red";
  }
}

function verificationLabel(v: VerificationStatus): string {
  switch (v) {
    case "LOGGED_IN":
      return "LOGGED_IN · Pre-Verified";
    case "VERIFIED":
      return "VERIFIED · Terverifikasi";
    case "UNVERIFIED":
      return "UNVERIFIED · Guest";
    case "FAILED":
      return "FAILED · Verifikasi Gagal";
  }
}

function renderCallView(): void {
  const call = state.activeCall;
  const showPrecall = call === null;
  const showWaiting = call !== null && (call.status === "QUEUED" || call.status === "RINGING");
  const showOngoing = call !== null && call.status === "ONGOING";
  const showSummary = call !== null && isFinalStatus(call.status);

  byId("viewPrecall").classList.toggle("hidden", !showPrecall);
  byId("viewWaiting").classList.toggle("hidden", !showWaiting);
  byId("viewOngoing").classList.toggle("hidden", !showOngoing);
  byId("viewSummary").classList.toggle("hidden", !showSummary);

  // Conflict banner
  byId("conflictCard").classList.toggle("hidden", !state.conflictCallUuid);
  if (state.conflictCallUuid) {
    byId("conflictCallUuid").textContent = state.conflictCallUuid;
  }

  if (showWaiting && call) {
    const statusEl = byId("waitStatusBadge");
    statusEl.textContent = call.status;
    statusEl.className = call.status === "RINGING" ? "badge badge-blue badge-pulse" : "badge badge-amber badge-pulse";

    byId("waitEmergencyBadge").classList.toggle("hidden", !isPriorityReason(call.callReason));
    const verifEl = byId("waitVerifBadge");
    verifEl.textContent = call.verificationStatus;
    verifEl.className = verificationBadgeClass(call.verificationStatus);

    byId("waitHeadline").textContent =
      call.status === "RINGING" ? "Agen BNI sedang dihubungi..." : "Menunggu Agen BNI yang tersedia...";
    byId("waitQueueSubtitle").textContent =
      call.status === "RINGING" ? "Status panggilan" : "Posisi antrean real-time";
    byId("waitQueueText").textContent =
      call.status === "RINGING"
        ? "Sedang berdering di agen..."
        : state.queuePosition !== null
          ? `Anda berada di antrean ke-${state.queuePosition}`
          : "Menghitung posisi antrean...";

    byId("waitReasonLabel").textContent = CALL_REASON_LABELS[call.callReason];
    byId("waitCallUuid").textContent = call.uuid;

    // Show callback phone input only if caller has no phone on file
    const hasPhone = Boolean(getKnownCallerPhone());
    byId("waitCallbackPhoneWrap").classList.toggle("hidden", hasPhone);
    byId<HTMLButtonElement>("btnWaitCallback").disabled = call.status === "RINGING";
  }

  if (showOngoing && call) {
    const vEl = byId("ongoingVerifPill");
    vEl.textContent = verificationLabel(call.verificationStatus);
    vEl.className = verificationBadgeClass(call.verificationStatus);
    byId("ongoingReasonLabel").textContent = CALL_REASON_LABELS[call.callReason];
    byId("callTimer").textContent = fmtDuration(state.elapsedSec);
    renderConsentUi();
    renderWebRtcPills();
    renderInCallActionCards();
    updateMuteButton();
  }

  if (showSummary && call) {
    renderSummaryView(call);
  }

  renderShareLocationButtons();
  renderActiveCallBanner();
}

function renderConsentUi(): void {
  const recPill = byId("recIndicator");
  const recText = byId("recIndicatorText");
  const card = byId("consentCard");
  const doneBanner = byId("consentDoneBanner");

  // The pill says "Direkam" only while `recording_state` is active; consent alone is not a recording.
  const rec = state.recording;
  if (rec.active) {
    recPill.className = "rec-pill recording";
    recText.textContent = "REC · Direkam";
    recPill.title = `Direkam sejak ${fmtTime(rec.startedAt)}`;
  } else {
    recPill.title = "";
  }

  if (state.consentDecision === "GIVEN") {
    if (!rec.active) {
      recPill.className = "rec-pill";
      recText.textContent = "Disetujui · Belum Direkam";
    }
    card.classList.add("hidden");
    doneBanner.className = "alert-box alert-success small";
    doneBanner.textContent = rec.active
      ? "✅ Persetujuan rekaman diterima (Tombol 1). Panggilan sedang direkam."
      : "✅ Persetujuan rekaman diterima (Tombol 1). Indikator REC menyala saat perekaman dimulai.";
    doneBanner.classList.remove("hidden");
  } else if (rec.active) {
    // Rejoin before consent_recorded arrives: recording_state is the truth for the pill.
    card.classList.add("hidden");
    doneBanner.classList.add("hidden");
  } else if (state.consentDecision === "DECLINED") {
    recPill.className = "rec-pill";
    recText.textContent = "Tanpa Rekam";
    card.classList.add("hidden");
    doneBanner.className = "alert-box alert-info small";
    doneBanner.textContent = "ℹ️ Anda menolak perekaman. Panggilan tetap berlanjut tanpa rekaman.";
    doneBanner.classList.remove("hidden");
  } else if (state.consentPrompt) {
    recPill.className = "rec-pill";
    recText.textContent = "Menunggu Persetujuan";
    byId("consentVersionBadge").textContent = state.consentPrompt.textVersion;
    byId("consentTextBody").textContent = state.consentPrompt.textBody;
    card.classList.remove("hidden");
    doneBanner.classList.add("hidden");
  } else {
    recPill.className = "rec-pill";
    recText.textContent = "Belum Direkam";
    card.classList.add("hidden");
    doneBanner.classList.add("hidden");
  }
}

function renderWebRtcPills(): void {
  const pill = byId("webrtcPill");
  const statsLine = byId("webrtcStatsLine");
  const s = state.lastStats;

  if (state.mediaState === "CONNECTED" && s) {
    if (s.candidateType === "RELAY") {
      pill.textContent = `TURN Relay${s.relayProtocol ? ` (${s.relayProtocol.toUpperCase()})` : ""}`;
      pill.className = "badge badge-amber";
    } else {
      pill.textContent = `Direct (${s.rawLocalType})`;
      pill.className = "badge badge-green";
    }
  } else if (state.mediaState === "RECONNECTING") {
    pill.textContent = "WebRTC: Reconnecting...";
    pill.className = "badge badge-amber badge-pulse";
  } else if (state.mediaState === "CONNECTING") {
    pill.textContent = "WebRTC: Connecting...";
    pill.className = "badge badge-blue badge-pulse";
  } else {
    pill.textContent = "WebRTC: Idle";
    pill.className = "badge";
  }

  if (s) {
    const totalBytes = s.outBytes + s.inBytes;
    const rtt = s.rttMs !== null ? `${s.rttMs} ms` : "—";
    statsLine.textContent = `↑ ${s.outPackets} pkt · ↓ ${s.inPackets} pkt · ${fmtBytes(totalBytes)} · RTT ${rtt}`;
  } else {
    statsLine.textContent = "↑ 0 pkt · ↓ 0 pkt · 0 B · RTT —";
  }

  const peerEl = byId("peerConnPill");
  if (!state.peerConn || state.peerConn.role !== "AGENT") {
    peerEl.textContent = "Agen: Terhubung";
    peerEl.className = "badge badge-green";
  } else if (state.peerConn.signaling === "DISCONNECTED" || state.peerConn.media === "DISCONNECTED") {
    peerEl.textContent = "Agen: Menyambung ulang...";
    peerEl.className = "badge badge-amber badge-pulse";
  } else {
    peerEl.textContent = "Agen: Terhubung";
    peerEl.className = "badge badge-green";
  }
}

function renderActionCardsHtml(): string {
  const parts: string[] = [];
  for (const b of state.cardBlocks) {
    parts.push(`
      <div class="action-card-block">
        <div class="row" style="justify-content:space-between;">
          <strong style="font-size:13px;color:var(--accent);">🛡️ Kartu Berhasil Diblokir</strong>
          <span class="badge badge-green">CONFIRMED</span>
        </div>
        <div class="small">Kartu: <code class="mono" style="color:var(--ink);">${escapeHtml(b.maskedNumber)}</code></div>
        <div class="small muted">Waktu: ${escapeHtml(fmtDateTime(b.blockedAt))}</div>
        <div class="row" style="justify-content:space-between;margin-top:2px;">
          <span class="small">Ref: <code class="mono" style="color:var(--ink);">${escapeHtml(b.blockRef)}</code></span>
          <button type="button" class="btn btn-secondary btn-sm" data-copy-ref="${escapeHtml(b.blockRef)}">📋 Salin Ref</button>
        </div>
      </div>
    `);
  }
  for (const t of state.ticketsCreated) {
    parts.push(`
      <div class="action-card-ticket">
        <div class="row" style="justify-content:space-between;">
          <strong style="font-size:13px;color:var(--brand);">🎫 Tiket Tindak Lanjut Dibuat</strong>
          <span class="badge badge-teal">NEW</span>
        </div>
        <div class="small" style="font-weight:600;">${escapeHtml(t.subject)}</div>
        <div class="row" style="justify-content:space-between;margin-top:2px;">
          <code class="mono" style="color:var(--brand);">${escapeHtml(t.ticketNumber)}</code>
          <button type="button" class="btn btn-sm" data-jump-ticket="${escapeHtml(t.ticketNumber)}">Lihat di Tiket →</button>
        </div>
      </div>
    `);
  }
  return parts.join("");
}

function bindActionCardHandlers(container: HTMLElement): void {
  container.querySelectorAll<HTMLButtonElement>("[data-copy-ref]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const ref = btn.dataset.copyRef ?? "";
      if (ref) void copyText(ref, "Kode Blokir");
    });
  });
  container.querySelectorAll<HTMLButtonElement>("[data-jump-ticket]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const ticketNo = btn.dataset.jumpTicket ?? "";
      if (ticketNo) void jumpToTicket(ticketNo);
    });
  });
}

function renderInCallActionCards(): void {
  const container = byId("inCallActionCards");
  const html = renderActionCardsHtml();
  if (!html) {
    container.innerHTML = "";
    container.classList.add("hidden");
    return;
  }
  container.innerHTML = html;
  container.classList.remove("hidden");
  bindActionCardHandlers(container);
}

function renderSummaryView(call: CallerCallResponse): void {
  const meta: Record<CallStatus, { icon: string; badge: string; title: string }> = {
    ENDED: { icon: "✅", badge: "badge badge-green", title: "Panggilan Selesai" },
    MISSED: { icon: "⏰", badge: "badge badge-amber", title: "Panggilan Tidak Terjawab" },
    FAILED: { icon: "⚠️", badge: "badge badge-red", title: "Koneksi Panggilan Terputus" },
    CANCELLED: { icon: "🚫", badge: "badge", title: "Panggilan Dibatalkan" },
    QUEUED: { icon: "📞", badge: "badge badge-amber", title: "Menunggu" },
    RINGING: { icon: "📞", badge: "badge badge-blue", title: "Berdering" },
    ONGOING: { icon: "📞", badge: "badge badge-green", title: "Berlangsung" },
  };
  const m = meta[call.status];
  byId("summaryIcon").textContent = m.icon;
  const badgeEl = byId("summaryStatusBadge");
  badgeEl.textContent = call.status;
  badgeEl.className = m.badge;
  byId("summaryHeadline").textContent = m.title;
  byId("summaryCallUuid").textContent = call.uuid;

  let durationSec = state.elapsedSec;
  if (call.answeredAt && call.endedAt) {
    const diff = Math.round((new Date(call.endedAt).getTime() - new Date(call.answeredAt).getTime()) / 1000);
    if (!Number.isNaN(diff) && diff >= 0) durationSec = diff;
  }
  byId("summaryDuration").textContent = fmtDuration(durationSec);

  const bytesUsed = state.lastStats ? state.lastStats.outBytes + state.lastStats.inBytes : 0;
  byId("summaryDataUsed").textContent = fmtBytes(bytesUsed);
  byId("summaryReason").textContent = CALL_REASON_LABELS[call.callReason];
  byId("summaryVerif").textContent = call.verificationStatus;

  // Callback receipt card
  const cbCard = byId("summaryCallbackCard");
  if (state.callbackTicket) {
    const t = state.callbackTicket;
    cbCard.innerHTML = `
      <div class="row" style="justify-content:space-between;">
        <strong style="font-size:13px;color:var(--brand);">📲 Permintaan Callback Terdaftar</strong>
        <span class="badge badge-teal">${escapeHtml(t.stageLabel)}</span>
      </div>
      <div class="small">${escapeHtml(t.subject)}</div>
      <div class="row" style="justify-content:space-between;margin-top:2px;">
        <code class="mono" style="color:var(--brand);">${escapeHtml(t.ticketNumber)}</code>
        <button type="button" class="btn btn-sm" data-jump-ticket="${escapeHtml(t.ticketNumber)}">Lihat Tiket →</button>
      </div>
    `;
    cbCard.classList.remove("hidden");
    bindActionCardHandlers(cbCard);
  } else {
    cbCard.innerHTML = "";
    cbCard.classList.add("hidden");
  }

  // Action cards collected during call / wrap-up
  const summaryCards = byId("summaryActionCards");
  const filteredHtml = renderActionCardsHtml();
  if (filteredHtml) {
    summaryCards.innerHTML = filteredHtml;
    summaryCards.classList.remove("hidden");
    bindActionCardHandlers(summaryCards);
  } else {
    summaryCards.innerHTML = "";
    summaryCards.classList.add("hidden");
  }

  // Callback CTA for MISSED / FAILED when no callback ticket has been created yet
  const showCallbackCta = (call.status === "MISSED" || call.status === "FAILED") && state.callbackTicket === null;
  byId("summaryCallbackCtaWrap").classList.toggle("hidden", !showCallbackCta);
  if (showCallbackCta) {
    byId("summaryCallbackPhoneWrap").classList.toggle("hidden", Boolean(getKnownCallerPhone()));
  }
}

function updateMuteButton(): void {
  const btn = byId<HTMLButtonElement>("btnMute");
  // Without a live mic (prompt open, refused, or no device) the button asks for it again instead of muting.
  const micOff = state.micState === "REQUESTING" || state.micState === "BLOCKED";
  btn.disabled = state.micState === "REQUESTING";
  btn.textContent =
    state.micState === "REQUESTING" ? "⏳ Menunggu izin mikrofon…" : micOff ? "🎤 Aktifkan Mikrofon" : voice.muted ? "🔇 Unmute" : "🎙️ Mute";
  btn.classList.toggle("btn-orange", voice.muted || micOff);
  btn.classList.toggle("btn-secondary", !voice.muted && !micOff);
}

const MIC_BLOCKED_HINT =
  "Mikrofon belum diizinkan: Anda tetap bisa mendengar agen. Izinkan mikrofon di browser, lalu klik 🎤 Aktifkan Mikrofon.";

async function handleEnableMicrophone(): Promise<void> {
  try {
    await voice.enableMicrophone();
    toast("🎙️ Mikrofon aktif");
  } catch (err) {
    toast(err instanceof MicrophoneError ? MIC_BLOCKED_HINT : err instanceof Error ? err.message : String(err), "warn");
  }
}

// =============================================================================
// Call Timer & Lifecycle Helpers
// =============================================================================

function startCallTimer(answeredAtIso: string | null): void {
  stopCallTimer();
  const parsed = answeredAtIso ? new Date(answeredAtIso).getTime() : NaN;
  state.ongoingStartedMs = Number.isNaN(parsed) ? Date.now() : parsed;
  const tick = () => {
    if (state.ongoingStartedMs === null) return;
    state.elapsedSec = Math.max(0, Math.floor((Date.now() - state.ongoingStartedMs) / 1000));
    byId("callTimer").textContent = fmtDuration(state.elapsedSec);
    renderActiveCallBanner();
  };
  tick();
  state.timerHandle = setInterval(tick, 1000);
}

function stopCallTimer(): void {
  if (state.timerHandle) {
    clearInterval(state.timerHandle);
    state.timerHandle = null;
  }
}

function closeWrapUpSocket(): void {
  if (state.wrapUpSocket) {
    state.wrapUpSocket.disconnect();
    state.wrapUpSocket = null;
  }
}

function openWrapUpListener(session: RealtimeSession): void {
  closeWrapUpSocket();
  const s = io(getBackendUrl(), {
    path: session.signalingPath || "/ws/signaling",
    auth: { token: session.callToken },
    transports: ["websocket"],
    reconnection: false,
  });
  state.wrapUpSocket = s;
  s.on("connect", () => {
    logEvent("Wrap-up linger socket connected (listening up to 60s for follow-up tickets)");
    setSocketStatus("Wrap-Up Linger", "warn");
  });
  s.on("ticket_created", (ev: TicketCreatedEvent) => handleTicketCreatedEvent(ev));
  s.on("disconnect", (reason) => {
    logEvent("Wrap-up linger socket closed", { reason });
    setSocketStatus("Idle");
    if (state.wrapUpSocket === s) state.wrapUpSocket = null;
  });
  s.on("connect_error", () => {
    setSocketStatus("Idle");
    if (state.wrapUpSocket === s) state.wrapUpSocket = null;
  });
}

function handleTicketCreatedEvent(ev: TicketCreatedEvent): void {
  logEvent("Event: ticket_created", ev);
  const already = state.ticketsCreated.some((t) => t.ticketNumber === ev.ticketNumber);
  if (!already) {
    state.ticketsCreated.push(ev);
    state.unreadTicketNotifs += 1;
    toast(`🎫 Tiket baru dibuat: ${ev.ticketNumber} (${ev.subject})`);
  }
  renderInCallActionCards();
  if (state.activeCall && isFinalStatus(state.activeCall.status)) {
    renderSummaryView(state.activeCall);
  }
  renderTicketBadge();
  if (state.wondr) void loadMyTickets(true);
}

function handleCardBlockedEvent(ev: CardBlockedEvent): void {
  logEvent("Event: card_blocked", ev);
  const already = state.cardBlocks.some((b) => b.blockRef === ev.blockRef);
  if (!already) {
    state.cardBlocks.push(ev);
    toast(`🛡️ Kartu ${ev.maskedNumber} berhasil diblokir (${ev.blockRef})`);
  }
  renderInCallActionCards();
  if (state.activeCall && isFinalStatus(state.activeCall.status)) {
    renderSummaryView(state.activeCall);
  }
}

async function applyCallState(next: CallerCallResponse): Promise<void> {
  const prevStatus = state.activeCall?.status ?? null;
  state.activeCall = next;

  if (next.status === "ONGOING") {
    if (prevStatus !== "ONGOING") {
      startCallTimer(next.answeredAt);
      toast("📞 Terhubung dengan Agen BNI!");
    }
    renderCallView();
    // Negotiate WebRTC voice with mediasoup SFU
    if (state.activeSession) {
      try {
        await voice.startMedia(state.activeSession, getIcePolicy());
        updateMuteButton();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logEvent("WebRTC startMedia failed", msg);
        if (err instanceof MicrophoneError) toast(MIC_BLOCKED_HINT, "warn");
        else toast(`Audio gagal dimulai (${msg}). Kontrol panggilan tetap aktif.`, "warn");
      }
    }
    applyHoldState(next.onHoldSince ? { onHold: true, since: next.onHoldSince } : { onHold: false });
    return;
  }


  if (isFinalStatus(next.status)) {
    forgetActiveCall(next.uuid);
    const sessionForLinger = state.activeSession;
    stopCallTimer();
    clearHoldGraceTimer();
    applyHoldState({ onHold: false });
    voice.stopAll();
    // The call socket is closed now, so the closing recording_state cannot arrive: recording ends with the call.
    state.recording = { active: false };
    setSocketStatus("Idle");
    renderCallView();

    if (next.status === "ENDED" && sessionForLinger && prevStatus !== "ENDED") {
      openWrapUpListener(sessionForLinger);
    }
    if (state.wondr) {
      void loadMyCalls(true);
      void loadMyTickets(true);
    }
    return;
  }

  // QUEUED or RINGING
  renderCallView();
}

async function attachCallSocketAndEnter(call: CallerCallResponse, session: RealtimeSession): Promise<void> {
  closeWrapUpSocket();
  state.activeCall = call;
  state.activeSession = session;
  state.conflictCallUuid = null;
  state.queuePosition = null;
  state.consentPrompt = null;
  state.consentDecision = null;
  state.recording = { active: false };
  clearHoldGraceTimer();
  applyHoldState({ onHold: false });
  state.cardBlocks = [];
  state.ticketsCreated = [];
  state.callbackTicket = null;
  state.lastStats = null;
  state.peerConn = null;
  state.elapsedSec = 0;
  state.ongoingStartedMs = null;

  rememberCallToken(call.uuid, session.callToken);
  rememberActiveCall(call.uuid);
  renderCallView();
  setSocketStatus("Connecting...", "warn");

  try {
    await voice.connectCallSocket(getBackendUrl(), session, (s) => {
      s.on("connect", () => {
        clearHoldGraceTimer();
        setSocketStatus("Connected", "ok");
      });
      s.on("disconnect", (reason) => {
        setSocketStatus(`Disconnected (${reason})`, "warn");
        // Stop hold music if the socket stays disconnected beyond the reconnect grace period.
        if (state.hold.onHold && !holdGraceTimer) {
          const graceMs = (state.activeSession?.reconnect.graceSec ?? 45) * 1000;
          holdGraceTimer = setTimeout(() => {
            holdGraceTimer = null;
            applyHoldState({ onHold: false });
          }, graceMs);
        }
      });
      s.on("connect_error", (err) => setSocketStatus(`Error: ${err.message}`, "err"));

      s.on("call_state", (payload: CallerCallResponse) => {
        logEvent("Event: call_state", payload);
        void applyCallState(payload);
      });

      s.on("queue_position", (payload: { position: number }) => {
        logEvent("Event: queue_position", payload);
        state.queuePosition = payload.position;
        renderCallView();
      });

      s.on("consent_prompt", (payload: ConsentPromptEvent) => {
        logEvent("Event: consent_prompt", { textVersion: payload.textVersion, textBody: payload.textBody });
        state.consentPrompt = payload;
        renderConsentUi();
      });

      s.on("consent_recorded", (payload: { decision: "GIVEN" | "DECLINED" }) => {
        logEvent("Event: consent_recorded", payload);
        state.consentDecision = payload.decision;
        renderConsentUi();
      });

      s.on("hold_state", (payload: HoldStateEvent) => {
        logEvent("Event: hold_state", payload);
        applyHoldState(payload);
      });

      s.on("recording_state", (payload: RecordingStateEvent) => {
        logEvent("Event: recording_state", payload);
        state.recording = payload;
        renderConsentUi();
      });

      s.on("card_blocked", (payload: CardBlockedEvent) => {
        handleCardBlockedEvent(payload);
      });

      s.on("ticket_created", (payload: TicketCreatedEvent) => {
        handleTicketCreatedEvent(payload);
      });

      s.on("peer_connection", (payload: PeerConnectionEvent) => {
        if (payload.role === "AGENT") {
          state.peerConn = payload;
          renderWebRtcPills();
        }
      });

      s.on("server_shutdown", (payload: { reason?: string }) => {
        logEvent("Event: server_shutdown", payload);
        toast("Server sedang restart — menyambung ulang...", "warn");
      });
    });

    // If rejoined an already-ONGOING call, start media immediately
    if (call.status === "ONGOING") {
      await applyCallState(call);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logEvent("Failed to connect call socket", msg);
    setSocketStatus("Failed", "err");
    toast(`Gagal terhubung ke signaling: ${msg}`, "danger");
  }
}

// =============================================================================
// Auth Actions (Core-Sim Wondr Auth)
// =============================================================================

async function handleWondrLogin(): Promise<void> {
  const phone = byId<HTMLInputElement>("loginPhone").value.trim();
  const password = byId<HTMLInputElement>("loginPassword").value;
  if (!phone || !password) {
    toast("Isi nomor HP dan password terlebih dahulu", "warn");
    return;
  }

  const btn = byId<HTMLButtonElement>("btnWondrLogin");
  btn.disabled = true;
  try {
    const url = `${getCoreUrl()}/wondr/auth/login`;
    logEvent("HTTP POST /wondr/auth/login", { phone, device_id: state.deviceId });
    const res = await apiFetch<WondrTokenResponse>(url, {
      method: "POST",
      body: { phone, password, device_id: state.deviceId },
    });
    const claims = decodeJwtPayload<WondrJwtClaims>(res.access_token);
    const expiresAtIso = claims.exp
      ? new Date(claims.exp * 1000).toISOString()
      : new Date(Date.now() + res.expires_in * 1000).toISOString();

    state.wondr = {
      accessToken: res.access_token,
      refreshToken: res.refresh_token,
      expiresAtIso,
      claims,
    };
    byId<HTMLInputElement>("lookupPhone").value = claims.phone;
    logEvent("Wondr login success", { cif: claims.cif, name: claims.name });
    toast(`Selamat datang, ${claims.name}!`);
    renderAuthPanels();
    void loadMyTickets(true);
    void loadMyCalls(true);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logEvent("Wondr login failed", msg);
    toast(msg, "danger");
  } finally {
    btn.disabled = false;
  }
}

async function handleRefreshToken(): Promise<void> {
  if (!state.wondr) return;
  const btn = byId<HTMLButtonElement>("btnRefreshToken");
  btn.disabled = true;
  try {
    const url = `${getCoreUrl()}/wondr/auth/refresh`;
    logEvent("HTTP POST /wondr/auth/refresh", { device_id: state.deviceId });
    const res = await apiFetch<WondrTokenResponse>(url, {
      method: "POST",
      body: { refresh_token: state.wondr.refreshToken, device_id: state.deviceId },
    });
    const claims = decodeJwtPayload<WondrJwtClaims>(res.access_token);
    const expiresAtIso = claims.exp
      ? new Date(claims.exp * 1000).toISOString()
      : new Date(Date.now() + res.expires_in * 1000).toISOString();

    state.wondr = {
      accessToken: res.access_token,
      refreshToken: res.refresh_token,
      expiresAtIso,
      claims,
    };
    logEvent("Wondr token refreshed", { exp: expiresAtIso });
    toast("Access token & refresh token berhasil diperbarui!");
    renderAuthPanels();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logEvent("Wondr refresh failed", msg);
    toast(msg, "danger");
  } finally {
    btn.disabled = false;
  }
}

async function handleWondrLogout(): Promise<void> {
  if (!state.wondr) return;
  const refreshToken = state.wondr.refreshToken;
  try {
    logEvent("HTTP POST /wondr/auth/logout");
    await apiFetch(`${getCoreUrl()}/wondr/auth/logout`, {
      method: "POST",
      body: { refresh_token: refreshToken },
    });
  } catch (err) {
    logEvent("Wondr logout warning", err instanceof Error ? err.message : String(err));
  }
  state.wondr = null;
  state.myTickets = [];
  state.selectedTicketNo = null;
  state.selectedTicketDetail = null;
  state.myCalls = [];
  state.conflictCallUuid = null;
  toast("Berhasil keluar dari akun wondr");
  renderAuthPanels();
  renderCallView();
  renderTicketBadge();
}

// =============================================================================
// Call Actions (Start, 409 Rejoin, Queue, Cancel, Callback, Consent, Hang-Up)
// =============================================================================

/** One tap on a reason button: guest session, then the call. */
async function handleStartGuestCall(callReason: CallReason): Promise<void> {
  const buttons = document.querySelectorAll<HTMLButtonElement>("[data-guest-reason]");
  buttons.forEach((b) => (b.disabled = true));
  state.conflictCallUuid = null;

  try {
    const guestSession = await backendFetch<GuestSessionResponse>("/api/guest/session", {
      method: "POST",
      body: { deviceId: state.deviceId },
    });
    state.guest = { token: guestSession.token, callUuid: guestSession.callUuid };
    logEvent("Guest session issued", { callUuid: guestSession.callUuid });
    renderIdentityHeader();

    const started = await backendFetch<StartCallResponse>("/api/calls", {
      method: "POST",
      token: guestSession.token,
      body: { callReason },
    });
    const { session, ...call } = started;
    logEvent("Guest call started", { uuid: call.uuid, status: call.status, callReason: call.callReason });
    void locationSharer.flush({ uuid: call.uuid, token: session.callToken });
    await attachCallSocketAndEnter(call, session);
  } catch (err) {
    handleStartCallError(err);
  } finally {
    buttons.forEach((b) => (b.disabled = false));
  }
}

function buildAuthCallContext(): { txRef?: string; txType?: string; txStatus?: string; cardLast4?: string } | undefined {
  if (!byId<HTMLInputElement>("ctxEnabled").checked) return undefined;
  const txRef = byId<HTMLInputElement>("ctxTxRef").value.trim();
  const txType = byId<HTMLInputElement>("ctxTxType").value.trim();
  const txStatus = byId<HTMLInputElement>("ctxTxStatus").value.trim();
  const cardLast4 = byId<HTMLInputElement>("ctxCardLast4").value.trim();

  if (cardLast4 && !/^\d{4}$/.test(cardLast4)) {
    throw new Error("cardLast4 harus tepat 4 digit angka (atau kosongkan)");
  }

  const ctx: { txRef?: string; txType?: string; txStatus?: string; cardLast4?: string } = {};
  if (txRef) ctx.txRef = txRef;
  if (txType) ctx.txType = txType;
  if (txStatus) ctx.txStatus = txStatus;
  if (cardLast4) ctx.cardLast4 = cardLast4;

  return Object.keys(ctx).length > 0 ? ctx : undefined;
}

async function handleStartAuthCall(): Promise<void> {
  if (!state.wondr) {
    toast("Silakan login wondr terlebih dahulu", "warn");
    return;
  }
  const callReason = byId<HTMLSelectElement>("authReason").value as CallReason;
  let context: { txRef?: string; txType?: string; txStatus?: string; cardLast4?: string } | undefined;
  try {
    context = buildAuthCallContext();
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), "warn");
    return;
  }

  const btn = byId<HTMLButtonElement>("btnStartAuthCall");
  btn.disabled = true;
  state.conflictCallUuid = null;

  try {
    const body: { callReason: CallReason; context?: typeof context } = { callReason };
    if (context) body.context = context;

    const started = await backendFetch<StartCallResponse>("/api/calls", {
      method: "POST",
      token: state.wondr.accessToken,
      body,
    });
    const { session, ...call } = started;
    logEvent("Authenticated call started", { uuid: call.uuid, status: call.status, context });
    void locationSharer.flush({ uuid: call.uuid, token: session.callToken });
    await attachCallSocketAndEnter(call, session);
  } catch (err) {
    handleStartCallError(err);
  } finally {
    btn.disabled = false;
  }
}

function handleStartCallError(err: unknown): void {
  const e = err as Error & { status?: number; code?: string; details?: { activeCallUuid?: string } };
  logEvent("Start call error", { status: e.status, code: e.code, message: e.message, details: e.details });

  if (e.status === 409 && e.details?.activeCallUuid) {
    state.conflictCallUuid = e.details.activeCallUuid;
    renderCallView();
    toast("Ada panggilan aktif — gunakan tombol Sambung Ulang", "warn");
    return;
  }
  toast(e.message || "Gagal memulai panggilan", "danger");
}

async function handleRejoinActiveCall(): Promise<void> {
  const uuid = state.conflictCallUuid;
  if (!uuid) return;

  // Prefer saved callToken (essential for Guest refresh recovery), else Wondr access token, else guest token
  const token =
    getRememberedCallToken(uuid) ??
    (state.authMode === "AUTH" ? state.wondr?.accessToken : undefined) ??
    state.guest?.token;

  if (!token) {
    toast("Tidak ada token yang cocok untuk menyambung ulang panggilan ini", "danger");
    return;
  }

  const btn = byId<HTMLButtonElement>("btnRejoinActive");
  btn.disabled = true;
  try {
    const rejoined = await backendFetch<RejoinSessionResponse>(`/api/calls/${encodeURIComponent(uuid)}/session`, {
      method: "POST",
      token,
    });
    logEvent("Rejoined active call", { uuid: rejoined.call.uuid, status: rejoined.call.status });
    toast(`Berhasil menyambung ulang panggilan (${rejoined.call.status})`);
    // A position tapped before the 409 belongs to this call, not to the next new one.
    void locationSharer.flush({ uuid: rejoined.call.uuid, token: rejoined.session.callToken });
    await attachCallSocketAndEnter(rejoined.call, rejoined.session);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logEvent("Rejoin failed", msg);
    toast(`Gagal menyambung ulang: ${msg}`, "danger");
  } finally {
    btn.disabled = false;
  }
}

/**
 * After a reload (or a crashed tab) the page forgot its call, but the backend still holds it ONGOING/QUEUED for the
 * reconnect grace period. Rejoin it with the remembered call token, like the real app does on launch. A guest has no
 * other way back: a new guest session's 409 does not reveal the active call.
 */
async function resumeRememberedCall(): Promise<void> {
  const uuid = getRememberedActiveCall();
  if (!uuid) return;
  const token = getRememberedCallToken(uuid);
  if (!token) {
    forgetActiveCall(uuid);
    return;
  }
  try {
    const rejoined = await backendFetch<RejoinSessionResponse>(`/api/calls/${encodeURIComponent(uuid)}/session`, {
      method: "POST",
      token,
    });
    logEvent("Resumed active call after reload", { uuid: rejoined.call.uuid, status: rejoined.call.status });
    toast(`Panggilan aktif dipulihkan (${rejoined.call.status})`);
    await attachCallSocketAndEnter(rejoined.call, rejoined.session);
  } catch (err) {
    const status = (err as { status?: number }).status;
    // Finished (409), not ours / gone (404) or token expired (401/403): nothing to resume. Network errors: keep it.
    if (status === 401 || status === 403 || status === 404 || status === 409) forgetActiveCall(uuid);
    logEvent("Could not resume remembered call", err instanceof Error ? err.message : String(err));
  }
}

async function handleRefreshQueuePosition(): Promise<void> {
  if (!state.activeCall) return;
  const btn = byId<HTMLButtonElement>("btnRefreshQueue");
  btn.disabled = true;
  try {
    const q = await backendFetch<QueuePositionResponse>(
      `/api/calls/${encodeURIComponent(state.activeCall.uuid)}/queue-position`,
      { token: getActiveCallAuthToken() },
    );
    logEvent("Queue position refreshed", q);
    state.queuePosition = q.position;
    if (q.status !== state.activeCall.status) {
      await applyCallState({ ...state.activeCall, status: q.status });
    } else {
      renderCallView();
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logEvent("Refresh queue failed", msg);
    toast(msg, "danger");
  } finally {
    btn.disabled = false;
  }
}

async function handleCancelCall(): Promise<void> {
  if (!state.activeCall) return;
  const btn = byId<HTMLButtonElement>("btnCancelCall");
  btn.disabled = true;
  try {
    const updated = await backendFetch<CallerCallResponse>(
      `/api/calls/${encodeURIComponent(state.activeCall.uuid)}/cancel`,
      { method: "POST", token: getActiveCallAuthToken() },
    );
    logEvent("Call cancelled by caller", updated);
    toast("Panggilan dibatalkan");
    await applyCallState(updated);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logEvent("Cancel call failed", msg);
    toast(msg, "danger");
  } finally {
    btn.disabled = false;
  }
}

async function handleRequestCallback(source: "waiting" | "summary"): Promise<void> {
  if (!state.activeCall) return;
  const btn = byId<HTMLButtonElement>(source === "waiting" ? "btnWaitCallback" : "btnSummaryCallback");
  const phoneInputId = source === "waiting" ? "waitCallbackPhone" : "summaryCallbackPhone";
  const manualPhone = byId<HTMLInputElement>(phoneInputId).value.trim();
  const phoneToSend = manualPhone || getKnownCallerPhone() || undefined;

  btn.disabled = true;
  try {
    const body = phoneToSend ? { phone: phoneToSend } : {};
    const ticket = await backendFetch<CustomerTicketDetailResponse>(
      `/api/calls/${encodeURIComponent(state.activeCall.uuid)}/callback`,
      { method: "POST", token: getActiveCallAuthToken(), body },
    );
    logEvent("Callback ticket created", { ticketNumber: ticket.ticketNumber, subject: ticket.subject });
    state.callbackTicket = ticket;
    if (phoneToSend) byId<HTMLInputElement>("lookupPhone").value = phoneToSend;
    toast(`📲 Tiket callback dibuat: ${ticket.ticketNumber}`);

    // If waiting in QUEUED, backend automatically cancels the call; reflect immediately
    if (state.activeCall.status === "QUEUED") {
      await applyCallState({
        ...state.activeCall,
        status: "CANCELLED",
        endedAt: new Date().toISOString(),
      });
    } else {
      renderCallView();
    }
    if (state.wondr) void loadMyTickets(true);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logEvent("Callback request failed", msg);
    toast(msg, "danger");
  } finally {
    btn.disabled = false;
  }
}

async function handleConsentDecision(decision: "GIVEN" | "DECLINED"): Promise<void> {
  if (!voice.socket || !state.activeCall || !state.consentPrompt) return;
  const btnGive = byId<HTMLButtonElement>("btnConsentGive");
  const btnDecline = byId<HTMLButtonElement>("btnConsentDecline");
  btnGive.disabled = true;
  btnDecline.disabled = true;

  try {
    const res = await emitAck<{ decision: "GIVEN" | "DECLINED" }>(voice.socket, "consent", {
      callUuid: state.activeCall.uuid,
      decision,
      textVersion: state.consentPrompt.textVersion,
      nonce: state.consentPrompt.nonce,
      deviceInfo: `wondr-mock-web/${state.deviceId}`,
    });
    logEvent("Consent acknowledged", res);
    state.consentDecision = res.decision;
    renderConsentUi();
    toast(res.decision === "GIVEN" ? "● Rekaman panggilan disetujui" : "Rekaman ditolak — panggilan dilanjutkan");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logEvent("Consent error", msg);
    toast(msg, "danger");
  } finally {
    btnGive.disabled = false;
    btnDecline.disabled = false;
  }
}

async function handleHangUp(): Promise<void> {
  if (!state.activeCall) return;
  const btn = byId<HTMLButtonElement>("btnHangUp");
  btn.disabled = true;
  try {
    const updated = await backendFetch<CallerCallResponse>(
      `/api/calls/${encodeURIComponent(state.activeCall.uuid)}/hang-up`,
      { method: "POST", token: getActiveCallAuthToken() },
    );
    logEvent("Call hung up by caller", updated);
    await applyCallState(updated);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logEvent("Hang-up failed", msg);
    toast(msg, "danger");
  } finally {
    btn.disabled = false;
  }
}

function handleCallAgain(): void {
  closeWrapUpSocket();
  stopCallTimer();
  clearHoldGraceTimer();
  applyHoldState({ onHold: false });
  voice.stopAll();

  setSocketStatus("Idle");
  state.activeCall = null;
  state.activeSession = null;
  state.queuePosition = null;
  state.consentPrompt = null;
  state.consentDecision = null;
  state.recording = { active: false };
  state.cardBlocks = [];
  state.ticketsCreated = [];
  state.callbackTicket = null;
  state.lastStats = null;
  state.peerConn = null;
  state.elapsedSec = 0;
  state.ongoingStartedMs = null;
  renderCallView();
}

// =============================================================================
// Tab 2: Tickets (3-Step Tracker, Detail, Reply, Guest Lookup)
// =============================================================================

function stageBadgeClass(stageLabel: CustomerTicketResponse["stageLabel"]): string {
  switch (stageLabel) {
    case "Dibuat":
      return "badge badge-blue";
    case "Diproses":
      return "badge badge-amber";
    case "Selesai":
      return "badge badge-green";
    case "Dibatalkan":
      return "badge badge-red";
  }
}

function renderTicketStepperHtml(t: CustomerTicketResponse): string {
  const isCancelled = t.status === "CANCELLED";
  const s1 = t.stage > 1 ? "done" : "active";
  const s2 = t.stage > 2 ? (isCancelled ? "done" : "done") : t.stage === 2 ? "active" : "";
  const s3 = t.stage === 3 ? (isCancelled ? "cancelled" : "done") : "";
  const s3Label = isCancelled ? "3. Dibatalkan" : "3. Selesai";
  return `
    <div class="stepper" role="list" aria-label="Progress Tiket">
      <div class="step ${s1}">1. Dibuat</div>
      <div class="step ${s2}">2. Diproses</div>
      <div class="step ${s3}">${s3Label}</div>
    </div>
  `;
}

function renderTicketDetailCardHtml(t: CustomerTicketDetailResponse, allowReply: boolean): string {
  const eventsHtml =
    t.events.length === 0
      ? `<div class="small muted">Belum ada pembaruan pada tiket ini.</div>`
      : t.events
          .map((e) => {
            const cls = e.fromBank ? "from-bank" : "from-customer";
            const sender = e.fromBank ? "🏦 Bank BNI" : "👤 Anda";
            const statusPart = e.status ? `<span class="badge" style="font-size:10px;">${escapeHtml(e.status)}</span>` : "";
            const body = e.message
              ? escapeHtml(e.message)
              : e.type === "CREATED"
                ? "Tiket dibuat dan masuk ke antrean tindak lanjut."
                : e.status
                  ? `Status berubah menjadi ${escapeHtml(e.status)}.`
                  : escapeHtml(e.type);
            return `
              <div class="tl-item ${cls}">
                <div class="tl-meta">
                  <span><strong>${sender}</strong> ${statusPart}</span>
                  <span>${escapeHtml(fmtDateTime(e.time))}</span>
                </div>
                <div>${body}</div>
              </div>
            `;
          })
          .join("");

  const resolutionHtml = t.resolutionNotes
    ? `
      <div class="alert-box alert-success">
        <div style="font-weight:700;margin-bottom:3px;">✅ Catatan Penyelesaian</div>
        <div>${escapeHtml(t.resolutionNotes)}</div>
      </div>
    `
    : "";

  const needsActionHtml = t.needsAction
    ? `<div class="alert-box alert-warn small">⚠️ <strong>Butuh Konfirmasi Anda:</strong> Mohon balas informasi yang diminta agar tim BNI dapat melanjutkan penanganan.</div>`
    : "";

  const replyBoxHtml =
    allowReply && t.status === "WAITING_CUSTOMER"
      ? `
        <div class="mobile-card" style="border-color:rgba(245,158,11,0.5);">
          <div class="mobile-card-title">
            <span>💬 Balas Konfirmasi Tiket</span>
            <span class="badge badge-amber">WAITING_CUSTOMER</span>
          </div>
          <textarea id="ticketReplyInput" placeholder="Tulis balasan atau konfirmasi Anda di sini..." maxlength="1000"></textarea>
          <button id="btnSendTicketReply" class="btn" type="button" style="width:100%;">Kirim Balasan</button>
        </div>
      `
      : "";

  return `
    <div class="mobile-card">
      <div class="row" style="justify-content:space-between;align-items:flex-start;">
        <div>
          <code class="mono" style="color:var(--brand);font-weight:700;">${escapeHtml(t.ticketNumber)}</code>
          <div style="font-weight:800;font-size:14.5px;margin-top:2px;">${escapeHtml(t.subject)}</div>
        </div>
        <span class="${stageBadgeClass(t.stageLabel)}">${escapeHtml(t.stageLabel)}</span>
      </div>

      <div class="row" style="gap:6px;">
        <span class="badge">${escapeHtml(TICKET_CATEGORY_LABELS[t.category] ?? t.category)}</span>
        <span class="badge">${escapeHtml(t.status)}</span>
        ${t.needsAction ? `<span class="badge badge-amber">Butuh Konfirmasi Anda</span>` : ""}
      </div>

      ${renderTicketStepperHtml(t)}
      ${needsActionHtml}
      ${resolutionHtml}

      <div class="stat-mini-grid">
        <div class="stat-mini">
          <div class="label">Target SLA</div>
          <div class="val small">${escapeHtml(t.slaDueAt ? fmtDateTime(t.slaDueAt) : "Dijeda / Selesai")}</div>
        </div>
        <div class="stat-mini">
          <div class="label">Diperbarui</div>
          <div class="val small">${escapeHtml(fmtDateTime(t.updatedAt))}</div>
        </div>
      </div>

      <div style="margin-top:4px;">
        <div class="small muted" style="font-weight:700;text-transform:uppercase;letter-spacing:0.03em;margin-bottom:6px;">
          Timeline Pembaruan
        </div>
        <div class="timeline">${eventsHtml}</div>
      </div>
    </div>
    ${replyBoxHtml}
  `;
}

async function loadMyTickets(silent = false): Promise<void> {
  if (!state.wondr) return;
  const listEl = byId("myTicketsList");
  if (!silent) listEl.innerHTML = `<div class="small muted">Memuat daftar tiket...</div>`;
  try {
    const page = await backendFetch<PageResponse<CustomerTicketResponse>>("/api/me/tickets?page=1&pageSize=20", {
      token: state.wondr.accessToken,
    });
    state.myTickets = page.items;
    renderMyTicketsList();
    renderTicketBadge();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logEvent("Load my tickets failed", msg);
    if (!silent) toast(msg, "danger");
    listEl.innerHTML = `<div class="alert-box alert-danger small">${escapeHtml(msg)}</div>`;
  }
}

function renderMyTicketsList(): void {
  const listEl = byId("myTicketsList");
  if (state.myTickets.length === 0) {
    listEl.innerHTML = `<div class="mobile-card small muted" style="text-align:center;">Belum ada tiket tindak lanjut.</div>`;
    return;
  }

  listEl.innerHTML = state.myTickets
    .map(
      (t) => `
      <div class="list-item-card" data-ticket-no="${escapeHtml(t.ticketNumber)}">
        <div class="row" style="justify-content:space-between;align-items:center;">
          <code class="mono" style="color:var(--brand);font-weight:700;">${escapeHtml(t.ticketNumber)}</code>
          <span class="${stageBadgeClass(t.stageLabel)}">${escapeHtml(t.stageLabel)}</span>
        </div>
        <div style="font-weight:700;font-size:13px;">${escapeHtml(t.subject)}</div>
        <div class="row" style="justify-content:space-between;gap:6px;">
          <span class="small muted">${escapeHtml(TICKET_CATEGORY_LABELS[t.category] ?? t.category)} · ${escapeHtml(fmtDateTime(t.updatedAt))}</span>
          ${t.needsAction ? `<span class="badge badge-amber">Butuh Konfirmasi Anda</span>` : ""}
        </div>
      </div>
    `,
    )
    .join("");

  listEl.querySelectorAll<HTMLElement>("[data-ticket-no]").forEach((card) => {
    card.addEventListener("click", () => {
      const no = card.dataset.ticketNo;
      if (no) void openMyTicketDetail(no);
    });
  });
}

async function openMyTicketDetail(ticketNo: string): Promise<void> {
  if (!state.wondr) return;
  state.selectedTicketNo = ticketNo;
  byId("myTicketsListView").classList.add("hidden");
  byId("myTicketDetailView").classList.remove("hidden");
  const bodyEl = byId("myTicketDetailBody");
  bodyEl.innerHTML = `<div class="small muted">Memuat detail tiket ${escapeHtml(ticketNo)}...</div>`;

  try {
    const detail = await backendFetch<CustomerTicketDetailResponse>(
      `/api/me/tickets/${encodeURIComponent(ticketNo)}`,
      { token: state.wondr.accessToken },
    );
    state.selectedTicketDetail = detail;
    bodyEl.innerHTML = renderTicketDetailCardHtml(detail, true);

    const sendBtn = document.getElementById("btnSendTicketReply") as HTMLButtonElement | null;
    if (sendBtn) {
      sendBtn.addEventListener("click", () => void handleReplyToTicket(ticketNo));
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logEvent("Get ticket detail failed", msg);
    bodyEl.innerHTML = `<div class="alert-box alert-danger small">${escapeHtml(msg)}</div>`;
  }
}

async function handleReplyToTicket(ticketNo: string): Promise<void> {
  if (!state.wondr) return;
  const input = document.getElementById("ticketReplyInput") as HTMLTextAreaElement | null;
  const btn = document.getElementById("btnSendTicketReply") as HTMLButtonElement | null;
  const message = input?.value.trim() ?? "";
  if (!message) {
    toast("Tulis pesan balasan terlebih dahulu", "warn");
    return;
  }
  if (btn) btn.disabled = true;
  try {
    const updated = await backendFetch<CustomerTicketDetailResponse>(
      `/api/me/tickets/${encodeURIComponent(ticketNo)}/reply`,
      { method: "POST", token: state.wondr.accessToken, body: { message } },
    );
    logEvent("Ticket reply sent", { ticketNumber: ticketNo, status: updated.status });
    toast("Balasan berhasil dikirim! Tiket kembali diproses.");
    state.selectedTicketDetail = updated;
    byId("myTicketDetailBody").innerHTML = renderTicketDetailCardHtml(updated, true);
    void loadMyTickets(true);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logEvent("Ticket reply failed", msg);
    toast(msg, "danger");
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function handleGuestTicketLookup(): Promise<void> {
  const ticketNumber = byId<HTMLInputElement>("lookupTicketNo").value.trim();
  const phone = byId<HTMLInputElement>("lookupPhone").value.trim();
  if (!ticketNumber || !phone) {
    toast("Masukkan nomor tiket dan nomor HP", "warn");
    return;
  }
  const btn = byId<HTMLButtonElement>("btnLookupTicket");
  const resultEl = byId("guestLookupResult");
  btn.disabled = true;
  resultEl.classList.remove("hidden");
  resultEl.innerHTML = `<div class="small muted">Mencari tiket ${escapeHtml(ticketNumber)}...</div>`;

  try {
    const detail = await backendFetch<CustomerTicketDetailResponse>("/api/guest/tickets/lookup", {
      method: "POST",
      body: { ticketNumber, phone },
    });
    state.guestLookupDetail = detail;
    logEvent("Guest ticket lookup found", { ticketNumber: detail.ticketNumber, stageLabel: detail.stageLabel });
    resultEl.innerHTML = renderTicketDetailCardHtml(detail, false);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logEvent("Guest ticket lookup failed", msg);
    resultEl.innerHTML = `<div class="alert-box alert-danger small">${escapeHtml(msg)}</div>`;
  } finally {
    btn.disabled = false;
  }
}

async function jumpToTicket(ticketNumber: string): Promise<void> {
  state.activeTab = "TICKETS";
  state.unreadTicketNotifs = 0;
  renderTabs();

  if (state.wondr) {
    await loadMyTickets(true);
    await openMyTicketDetail(ticketNumber);
  } else {
    byId<HTMLInputElement>("lookupTicketNo").value = ticketNumber;
    const phone = getKnownCallerPhone();
    if (phone) byId<HTMLInputElement>("lookupPhone").value = phone;
    if (byId<HTMLInputElement>("lookupPhone").value.trim()) {
      await handleGuestTicketLookup();
    }
  }
}

// =============================================================================
// Tab 3: Call History (`GET /api/me/calls`)
// =============================================================================

function callStatusBadgeClass(status: CallStatus): string {
  switch (status) {
    case "ENDED":
      return "badge badge-green";
    case "ONGOING":
      return "badge badge-teal";
    case "QUEUED":
    case "RINGING":
      return "badge badge-amber";
    case "MISSED":
    case "FAILED":
      return "badge badge-red";
    case "CANCELLED":
      return "badge";
  }
}

async function loadMyCalls(silent = false): Promise<void> {
  if (!state.wondr) return;
  const listEl = byId("historyList");
  if (!silent) listEl.innerHTML = `<div class="small muted">Memuat riwayat panggilan...</div>`;

  try {
    const page = await backendFetch<PageResponse<CallerCallResponse>>("/api/me/calls?page=1&pageSize=20", {
      token: state.wondr.accessToken,
    });
    state.myCalls = page.items;
    renderMyCallsList();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logEvent("Load call history failed", msg);
    if (!silent) toast(msg, "danger");
    listEl.innerHTML = `<div class="alert-box alert-danger small">${escapeHtml(msg)}</div>`;
  }
}

function renderMyCallsList(): void {
  const listEl = byId("historyList");
  if (state.myCalls.length === 0) {
    listEl.innerHTML = `<div class="mobile-card small muted" style="text-align:center;">Belum ada riwayat panggilan.</div>`;
    return;
  }

  listEl.innerHTML = state.myCalls
    .map((c) => {
      let durText = "";
      if (c.answeredAt && c.endedAt) {
        const sec = Math.max(0, Math.round((new Date(c.endedAt).getTime() - new Date(c.answeredAt).getTime()) / 1000));
        durText = ` · Durasi ${fmtDuration(sec)}`;
      }
      return `
        <div class="list-item-card list-item-static">
          <div class="row" style="justify-content:space-between;align-items:center;">
            <strong style="font-size:13px;">${escapeHtml(CALL_REASON_LABELS[c.callReason] ?? c.callReason)}</strong>
            <span class="${callStatusBadgeClass(c.status)}">${escapeHtml(c.status)}</span>
          </div>
          <div class="row" style="gap:6px;">
            <span class="${verificationBadgeClass(c.verificationStatus)}">${escapeHtml(c.verificationStatus)}</span>
            ${isPriorityReason(c.callReason) ? `<span class="badge badge-red">⚡ Prioritas</span>` : ""}
          </div>
          <div class="small muted">
            Mulai: ${escapeHtml(fmtDateTime(c.queuedAt))}${c.endedAt ? ` · Selesai: ${escapeHtml(fmtTime(c.endedAt))}` : ""}${escapeHtml(durText)}
          </div>
          <div class="mono muted" style="font-size:11px;">ID: ${escapeHtml(c.uuid)}</div>
        </div>
      `;
    })
    .join("");
}

// =============================================================================
// Initialization & Event Wiring
// =============================================================================

function applyContextPreset(presetKey: string): void {
  const preset = CONTEXT_PRESETS[presetKey];
  if (!preset) return;
  byId<HTMLInputElement>("ctxTxRef").value = preset.txRef;
  byId<HTMLInputElement>("ctxTxType").value = preset.txType;
  byId<HTMLInputElement>("ctxTxStatus").value = preset.txStatus;
  byId<HTMLInputElement>("ctxCardLast4").value = preset.cardLast4;

  document.querySelectorAll<HTMLButtonElement>("[data-preset]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.preset === presetKey);
  });
}

function init(): void {
  // Restore persisted settings
  state.deviceId = loadOrCreateDeviceId();
  byId("deviceIdLabel").textContent = state.deviceId;

  const origin = defaultOrigin();
  const savedBackend = localStorage.getItem(STORAGE_KEYS.backendUrl);
  const useBackend = savedBackend && (!isRemoteHost() || !savedBackend.includes("localhost")) ? savedBackend : origin;
  byId<HTMLInputElement>("backendUrl").value = useBackend;

  const savedCore = localStorage.getItem(STORAGE_KEYS.coreUrl);
  const useCore = savedCore && (!isRemoteHost() || !savedCore.includes("localhost")) ? savedCore : origin;
  byId<HTMLInputElement>("coreUrl").value = useCore;
  const savedIce = localStorage.getItem(STORAGE_KEYS.icePolicy);
  if (savedIce === "all" || savedIce === "relay") byId<HTMLSelectElement>("icePolicy").value = savedIce;

  byId<HTMLInputElement>("backendUrl").addEventListener("change", () => {
    localStorage.setItem(STORAGE_KEYS.backendUrl, getBackendUrl());
  });
  byId<HTMLInputElement>("coreUrl").addEventListener("change", () => {
    localStorage.setItem(STORAGE_KEYS.coreUrl, getCoreUrl());
  });
  byId<HTMLSelectElement>("icePolicy").addEventListener("change", () => {
    localStorage.setItem(STORAGE_KEYS.icePolicy, getIcePolicy());
    logEvent("ICE Policy changed", { icePolicy: getIcePolicy() });
  });
  byId("btnResetDevice").addEventListener("click", () => {
    if (state.activeCall && isActiveStatus(state.activeCall.status)) {
      toast("Akhiri panggilan aktif sebelum mengganti Device ID", "warn");
      return;
    }
    state.deviceId = generateDeviceId();
    localStorage.setItem(STORAGE_KEYS.deviceId, state.deviceId);
    byId("deviceIdLabel").textContent = state.deviceId;
    logEvent("Generated new Device ID", { deviceId: state.deviceId });
    toast(`Device ID baru: ${state.deviceId}`);
  });

  // Auth mode switching
  byId("btnModeGuest").addEventListener("click", () => {
    if (state.activeCall && isActiveStatus(state.activeCall.status)) {
      toast("Tidak dapat mengganti mode saat panggilan sedang aktif", "warn");
      return;
    }
    state.authMode = "GUEST";
    state.conflictCallUuid = null;
    renderAuthPanels();
    renderCallView();
  });

  byId("btnModeAuth").addEventListener("click", () => {
    if (state.activeCall && isActiveStatus(state.activeCall.status)) {
      toast("Tidak dapat mengganti mode saat panggilan sedang aktif", "warn");
      return;
    }
    state.authMode = "AUTH";
    state.conflictCallUuid = null;
    renderAuthPanels();
    renderCallView();
    if (state.wondr) {
      void loadMyTickets(true);
      void loadMyCalls(true);
    }
  });

  byId<HTMLSelectElement>("authReason").addEventListener("change", () => renderPriorityHints());

  // Context toggle & presets
  byId<HTMLInputElement>("ctxEnabled").addEventListener("change", (ev) => {
    const checked = (ev.target as HTMLInputElement).checked;
    byId("ctxFieldsWrap").classList.toggle("hidden", !checked);
  });
  document.querySelectorAll<HTMLButtonElement>("[data-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.preset;
      if (key) applyContextPreset(key);
    });
  });

  // Auth buttons
  byId("btnWondrLogin").addEventListener("click", () => void handleWondrLogin());
  byId("btnRefreshToken").addEventListener("click", () => void handleRefreshToken());
  byId("btnWondrLogout").addEventListener("click", () => void handleWondrLogout());

  // Call start & 409 recovery
  document.querySelectorAll<HTMLButtonElement>("[data-guest-reason]").forEach((btn) => {
    btn.addEventListener("click", () => void handleStartGuestCall(btn.dataset.guestReason as CallReason));
  });
  byId("btnStartAuthCall").addEventListener("click", () => void handleStartAuthCall());
  document.querySelectorAll<HTMLButtonElement>("[data-share-location]").forEach((b) => {
    b.addEventListener("click", () => void locationSharer.share());
  });
  byId("btnRejoinActive").addEventListener("click", () => void handleRejoinActiveCall());
  byId("btnDismissConflict").addEventListener("click", () => {
    state.conflictCallUuid = null;
    renderCallView();
  });

  // Waiting room buttons
  byId("btnRefreshQueue").addEventListener("click", () => void handleRefreshQueuePosition());
  byId("btnCancelCall").addEventListener("click", () => void handleCancelCall());
  byId("btnWaitCallback").addEventListener("click", () => void handleRequestCallback("waiting"));

  // Ongoing call buttons
  byId("btnConsentGive").addEventListener("click", () => void handleConsentDecision("GIVEN"));
  byId("btnConsentDecline").addEventListener("click", () => void handleConsentDecision("DECLINED"));
  byId("btnMute").addEventListener("click", () => {
    if (!voice.microphoneActive) {
      void handleEnableMicrophone();
      return;
    }
    voice.toggleMute();
    updateMuteButton();
  });
  byId("btnRestartIce").addEventListener("click", async () => {
    const btn = byId<HTMLButtonElement>("btnRestartIce");
    btn.disabled = true;
    try {
      await voice.restartIce();
      toast("ICE berhasil di-restart");
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "danger");
    } finally {
      btn.disabled = false;
    }
  });
  byId("btnHangUp").addEventListener("click", () => void handleHangUp());

  // Summary buttons
  byId("btnSummaryCallback").addEventListener("click", () => void handleRequestCallback("summary"));
  byId("btnCallAgain").addEventListener("click", () => handleCallAgain());

  // Active call return banner
  byId("activeCallBanner").addEventListener("click", () => {
    state.activeTab = "CALL";
    renderTabs();
  });

  // Bottom 3-tab navigation
  byId("navCall").addEventListener("click", () => {
    state.activeTab = "CALL";
    renderTabs();
  });
  byId("navTickets").addEventListener("click", () => {
    state.activeTab = "TICKETS";
    state.unreadTicketNotifs = 0;
    renderTabs();
    if (state.wondr) void loadMyTickets(true);
  });
  byId("navHistory").addEventListener("click", () => {
    state.activeTab = "HISTORY";
    renderTabs();
    if (state.wondr) void loadMyCalls(true);
  });

  // Tab 2: Tickets controls
  byId("btnRefreshTickets").addEventListener("click", () => void loadMyTickets(false));
  byId("btnBackToTickets").addEventListener("click", () => {
    state.selectedTicketNo = null;
    state.selectedTicketDetail = null;
    byId("myTicketDetailView").classList.add("hidden");
    byId("myTicketsListView").classList.remove("hidden");
  });
  byId("btnRefreshTicketDetail").addEventListener("click", () => {
    if (state.selectedTicketNo) void openMyTicketDetail(state.selectedTicketNo);
  });
  byId("btnLookupTicket").addEventListener("click", () => void handleGuestTicketLookup());

  // Tab 3: History controls
  byId("btnRefreshHistory").addEventListener("click", () => void loadMyCalls(false));
  byId("btnHistoryGoLogin").addEventListener("click", () => {
    state.authMode = "AUTH";
    state.activeTab = "CALL";
    renderAuthPanels();
    renderTabs();
  });

  // Telemetry log clear
  byId("btnClearLog").addEventListener("click", () => {
    byId("telemetryLog").textContent = "";
    state.logCount = 0;
    byId("logCountBadge").textContent = "0";
  });

  // Initial render
  renderAuthPanels();
  renderCallView();
  renderTabs();
  logEvent("wondr Care Client Mockup initialized", {
    deviceId: state.deviceId,
    backendUrl: getBackendUrl(),
    coreUrl: getCoreUrl(),
    icePolicy: getIcePolicy(),
  });

  void resumeRememberedCall();
}

init();
