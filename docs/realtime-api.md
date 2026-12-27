# Realtime Signaling & VoIP API (`wondr Care`)

Developer guide for **Mobile (React Native + `mediasoup-client` + `socket.io-client`)** and **Web (Browser + `mediasoup-client` + `socket.io-client`)** clients connecting to the `wondr Care` VoIP signaling server.

> **Architecture note:** Audio flows through a dedicated **mediasoup SFU** (never peer-to-peer). Because mediasoup does not exchange raw SDP offers/answers, clients use **`mediasoup-client`** over **Socket.IO** (`path: "/ws/signaling"`) to negotiate transports, producers, and consumers.

---

## 1. REST Session Bootstrap

Before opening a Socket.IO **call socket**, clients obtain a short-lived `session` object (containing a call-scoped `callToken`, time-limited `coturn` ICE credentials, and reconnect parameters) via REST. All responses containing credentials carry `Cache-Control: no-store`.

### Endpoints

| Endpoint | Who | Purpose |
| --- | --- | --- |
| `POST /api/calls` | Caller (Wondr RS256 or Guest JWT) | Creates a `QUEUED` call (`201 Created`). Response includes caller-safe call fields + `session` (`role = "CALLER"`). |
| `POST /api/calls/:uuid/answer` | Assigned `AGENT` (Staff JWT) | Transitions `RINGING → ONGOING` (`200 OK`). Response includes full call fields + `session` (`role = "AGENT"`). |
| `POST /api/calls/:uuid/session` | Caller or Assigned `AGENT` | Issues a fresh `session` for an active call (`QUEUED`, `RINGING`, or `ONGOING`). Use this to **rejoin** after app restart/409 conflict or to **renew** an expiring `callToken` / TURN credential. Returns `{ call, session }`; returns `409 CONFLICT` once the call is finished. |
| `GET /api/turn-credentials` | Caller or `AGENT` | Issues standalone time-limited ICE/TURN credentials (`{ iceServers, iceExpiresAt }`) outside a call (e.g., pre-call network readiness check or agent softphone warm-up). |

### `session` Object Shape

```json
{
  "callToken": "eyJhbGciOiJIUzI1NiIs...",
  "expiresAt": "2026-12-07T06:00:00.000Z",
  "signalingPath": "/ws/signaling",
  "iceServers": [
    {
      "urls": [
        "turn:localhost:3478?transport=udp",
        "turn:localhost:3478?transport=tcp"
      ],
      "username": "1796623200:call-01J...-caller",
      "credential": "base64-hmac-sha1-credential="
    }
  ],
  "iceExpiresAt": "2026-12-07T06:00:00.000Z",
  "reconnect": {
    "graceSec": 45,
    "retryDelaysMs": [2000, 5000, 10000]
  }
}
```

- `callToken` is strictly bound to `(callUuid, role, deviceId)`. For a `CALLER`, it also authorizes caller REST routes for that single call (`cancel`, `hang-up`, `queue-position`, `session`, `callback`), because calls can outlive the 15-minute guest JWT.
- `expiresAt` applies only to **new handshakes** — an already-connected socket is not disconnected when its token expires. Before reconnecting after `expiresAt`, call `POST /api/calls/:uuid/session`.

---

## 2. Socket.IO Handshake & Authentication

Connect to the backend HTTP(S) origin with `path: "/ws/signaling"` and pass the token in `auth.token` (browsers & mobile SDKs) or via the `Authorization: Bearer <token>` handshake header (non-browser clients such as Postman Socket.IO). Tokens passed in URL query parameters (`?token=...`) are **always rejected**.

```ts
import { io } from "socket.io-client";

const socket = io(API_BASE_URL, {
  path: "/ws/signaling",
  auth: { token },
  transports: ["websocket"], // recommended for mobile & sticky-session LBs
});
```

The server accepts **two kinds of sockets** on `/ws/signaling`:

### A. Call Socket (`auth.token` = `callToken`)
- Used by the **Caller** (mobile) from `POST /api/calls` onward, and by the **Agent** (web) from `POST /api/calls/:uuid/answer` onward.
- The server verifies the call exists, belongs to this participant (`deviceId` for `CALLER`, `agentId` for `AGENT`), and has not been finished for longer than the wrap-up linger window (`60 s`).
- Joins the call room immediately and pushes initial state:
  - `call_state` (caller-safe fields for `CALLER`; full staff fields for `AGENT`).
  - `peer_connection` for the other participant if their connection state is already known.
  - If `CALLER` and `status === "QUEUED"`: `queue_position`.
  - If `CALLER` and `status === "ONGOING"`: `consent_prompt` (if undecided) or `consent_recorded` (if already answered).
  - If `status === "ONGOING"` (`CALLER` **and** `AGENT`): `hold_state` with the current hold state (`{ onHold: true, since }` or `{ onHold: false }`), and `recording_state` with the current recording flag (REC indicator).
  - If the call's assigned `AGENT` and the call has been answered: `caller_location`, when the caller has shared a location.
- Once a call reaches a final status (`ENDED`, `FAILED`, `CANCELLED`, `MISSED`), sockets remain connected for **60 seconds** (so the agent can finish wrap-up notes or create a follow-up ticket and the caller receives `ticket_created`), then the server closes them cleanly.
- **An agent's call socket lives only as long as the assignment.** When the call leaves its agent (`reject`, ring timeout, a forced return to the queue, or a reassignment), the server disconnects that agent's call sockets before emitting anything about the change (client `disconnect` reason `"io server disconnect"`, which Socket.IO does not retry). This is not a dropped connection: no `SIGNALING_DISCONNECTED`, no grace timer, and no `peer_connection` to the caller. A handshake still in flight at that moment is disconnected right after `connect`, without any event; a later handshake is refused with `NOT_FOUND`. If the call rings the same agent again, they open a new call socket. Their **agent socket** is not affected and still gets the `call_state` that closes the ringing popup.

### B. Agent Socket (`auth.token` = Staff JWT of an active `AGENT`)
- Opened once when an `AGENT` logs into the Web Workspace (separate from any per-call socket).
- Non-`AGENT` staff tokens (`SUPERVISOR`, `ADMIN`) are rejected with `FORBIDDEN`. Deactivated or invalid tokens are rejected with `UNAUTHORIZED`.
- Feeds in-memory **Agent Presence** (multi-tab safe: an agent is considered connected as long as at least one tab has an open agent socket).
- Immediately pushes:
  - `agent_state` (`{ availability, statusChangedAt }`).
  - `incoming_call` immediately if a call is already `RINGING` for this agent (handles mid-ring page refresh).
- When the agent's **last** socket disconnects, the server waits `AGENT_OFFLINE_GRACE_SEC` (default `15 s`). If they do not reconnect in time and their status is `AVAILABLE`, the backend transitions them to `OFFLINE` so calls are not routed to a dead browser.

### Handshake Rejection (`connect_error`)

When the handshake fails, Socket.IO fires `connect_error` with `err.message` and `err.data`:

```ts
socket.on("connect_error", (err: Error & { data?: { code?: string; retryAfterSec?: number } }) => {
  // err.data.code: "UNAUTHORIZED" | "FORBIDDEN" | "NOT_FOUND" | "CONFLICT" | "RATE_LIMITED" | "INTERNAL_ERROR"
});
```

---

## 3. Client → Server Events (Call Socket)

Every Client → Server event is valid **only on a Call Socket**, validates its payload with zod, applies the per-socket rate limit, and replies through Socket.IO's **acknowledgement callback**:

```ts
type SignalingAck<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string } };
```

Helper wrapper:

```ts
function emitAck<T>(socket: Socket, event: string, payload: unknown = {}): Promise<T> {
  return new Promise((resolve, reject) => {
    socket.emit(event, payload, (res: SignalingAck<T>) => {
      if (res.ok) resolve(res.data);
      else reject(Object.assign(new Error(res.error.message), { code: res.error.code }));
    });
  });
}
```

> **Precondition for all media events:** The call must be `ONGOING` and (for `AGENT`) still assigned to that agent. Otherwise the server replies `{ ok: false, error: { code: "CONFLICT" | "NOT_FOUND", ... } }`.

### Event Reference

| Event | Who | Request Payload | Ack `data` on Success | Notes |
| --- | --- | --- | --- | --- |
| `get_rtp_capabilities` | Caller, Agent | `{}` (or omitted) | `{ rtpCapabilities: RtpCapabilities }` | Opens the SFU router room if missing. Start here on initial join and after any SFU `NOT_FOUND` recovery. |
| `create_transport` | Caller, Agent | `{ direction: "send" \| "recv" }` | `{ id: string, iceParameters: IceParameters, iceCandidates: IceCandidate[], dtlsParameters: DtlsParameters }` | Creates a WebRTC transport on the SFU. Calling again for the same direction replaces (closes) the previous transport for that peer. |
| `connect_transport` | Caller, Agent | `{ transportId: string, dtlsParameters: DtlsParameters }` | `{}` | Completes the DTLS handshake on the SFU transport. |
| `restart_ice` | Caller, Agent | `{ transportId: string }` | `{ iceParameters: IceParameters }` | Generates fresh ICE credentials on an existing SFU transport; pass `iceParameters` to `transport.restartIce({ iceParameters })`. |
| `produce` | Caller, Agent | `{ transportId: string, rtpParameters: RtpParameters }` | `{ producerId: string }` | Publishes the peer's audio track (Opus) on its `send` transport. On success, the server emits `producer_ready { role }` to the **other** participant. |
| `consume` | Caller, Agent | `{ transportId: string, rtpCapabilities: RtpCapabilities }` | `{ consumer: ConsumerParams \| null }` | Subscribes to the **other** participant's audio producer on the `recv` transport. Returns `{ consumer: null }` if the peer is not producing yet. Consumers start **paused** — call `resume_consumer` right after creating the local consumer. |
| `resume_consumer` | Caller, Agent | `{ consumerId: string }` | `{}` | Unpauses the SFU consumer so audio RTP starts flowing. |
| `media_connected` | Caller, Agent | `{ candidateType: "DIRECT" \| "RELAY" }` | `{}` | Reports active ICE candidate type detected from `getStats()`. Cancels any media grace timer, records `MEDIA_CONNECTED` / `MEDIA_RECONNECTED`, and broadcasts `peer_connection`. |
| `media_disconnected` | Caller, Agent | `{}` (or omitted) | `{}` | Reports ICE/DTLS drop while signaling stays alive. Starts the 45 s media grace timer, records `MEDIA_DISCONNECTED`, and broadcasts `peer_connection`. |
| `consent` | **Caller only** | `{ callUuid: string, decision: "GIVEN" \| "DECLINED", textVersion: string, nonce: string, deviceInfo?: string \| null }` | `{ decision: "GIVEN" \| "DECLINED" }` | Submits "Tombol 1" recording consent. `callUuid` must match the token's call. On commit, the server broadcasts `consent_recorded` to the call room. `AGENT` gets `FORBIDDEN`. |

`ConsumerParams` shape when non-null:

```ts
type ConsumerParams = {
  id: string;
  producerId: string;
  kind: "audio";
  rtpParameters: RtpParameters;
};
```

---

## 4. Server → Client Events

### A. Call Socket Events

#### `call_state`
Emitted on join and on every persisted call state change (`CALL_CHANGED`). **Payloads are strictly filtered by role:**

- **For `CALLER` (caller-safe only — never exposes `agentId`, `agentNotes`, `verifiedBy`, `deviceId`, or internal counts):**
  ```json
  {
    "uuid": "01JEXAMPLECALLUUID00000001",
    "status": "ONGOING",
    "callReason": "BLOCK_CARD",
    "verificationStatus": "LOGGED_IN",
    "queuedAt": "2026-12-07T05:00:00.000Z",
    "answeredAt": "2026-12-07T05:00:12.000Z",
    "endedAt": null,
    "onHoldSince": null
  }
  ```
- **For `AGENT` (full staff call view, same shape as `GET /api/calls/:uuid`):**
  ```json
  {
    "uuid": "01JEXAMPLECALLUUID00000001",
    "callerType": "AUTHENTICATED",
    "customerId": 42,
    "customer": {
      "id": 42,
      "cif": "SIM-CIF-01",
      "fullName": "Nadia Putri",
      "phone": "080000000001",
      "hasWondrAccount": true
    },
    "deviceId": "ios-device-abc",
    "guestName": null,
    "guestPhone": null,
    "callReason": "BLOCK_CARD",
    "verificationStatus": "LOGGED_IN",
    "failedVerifications": 0,
    "transactionCheckPassed": false,
    "verifiedBy": null,
    "verifiedAt": null,
    "agentId": 10,
    "status": "ONGOING",
    "queuedAt": "2026-12-07T05:00:00.000Z",
    "answeredAt": "2026-12-07T05:00:12.000Z",
    "endedAt": null,
    "durationSec": null,
    "endedBy": null,
    "agentNotes": null,
    "candidateType": "DIRECT"
  }
  ```

#### `queue_position` *(CALLER only)*
Emitted on join while `QUEUED` and whenever the caller's 1-based queue position changes:
```json
{ "position": 2 }
```

#### `consent_prompt` *(CALLER only)*
Emitted when the call is `ANSWERED` (and on rejoin while `ONGOING` and undecided):
```json
{
  "textVersion": "v1.0",
  "textBody": "Tekan 1 / Setuju untuk mengizinkan perekaman panggilan demi keamanan & kualitas layanan BNI",
  "textHash": "3f9a...64-hex-sha256...",
  "nonce": "a1B2c3D4e5F6g7H8.mac-signature-here"
}
```

#### `consent_recorded` *(CALLER & AGENT)*
Emitted to the call room once recording consent is committed (and to a rejoining `CALLER` if already decided):
```json
{ "decision": "GIVEN" }
```
(`"GIVEN"` or `"DECLINED"`.) Consent is not the same as recording: light the REC indicator only from `recording_state`.

#### `hold_state` *(CALLER & AGENT)*
Sent to both participants on `HOLD_STARTED` / `HOLD_ENDED` and immediately on (re)join while `status === "ONGOING"`:
```json
{ "onHold": true, "since": "2026-12-07T05:01:00.000Z" }
```
```json
{ "onHold": false }
```
- **Caller app rules:**
  1. When `onHold === true`: pause your local mic `producer` (`producer.pause()`), play your bundled hold music locally on a loop through the call's audio session (`AVAudioSession` `.playAndRecord` on iOS / `MODE_IN_COMMUNICATION` on Android), and show the hold state + timer from `since`.
  2. Never try to unpause/resume media on your own; the SFU enforces hold server-side (`consumer.pause()` on both peers) and keeps reconnected consumers paused until the agent calls `POST /api/calls/:uuid/resume`.
  3. When `onHold === false`, or when `call_state.status` reaches a final state (`ENDED` / `FAILED` / `CANCELLED` / `MISSED`), or when the socket stays disconnected beyond the grace period: stop the hold music and (if still `ONGOING` and not user-muted) resume your mic `producer`.
  4. On reconnect/rejoin, restore hold music and mic pause immediately from the `hold_state` pushed on join (or `call_state.onHoldSince`).
- **Agent app rules:**
  1. Call `POST /api/calls/:uuid/hold` to hold and `POST /api/calls/:uuid/resume` to resume. Never hold purely client-side by replacing the mic track — the SFU pauses both consumers server-side so neither side can hear the other and the hold is audited in `CALL_EVENT` and visible on the supervisor wallboard.
  2. Drive the "On hold mm:ss" badge/timer from `hold_state` / `call_state.onHoldSince`.

#### `recording_state` *(CALLER & AGENT)*
Drives the **REC indicator on both sides** (PRD §4.4.B, §5.2.A). It tells whether the SFU is really recording the call:
```json
{ "active": true, "startedAt": "2026-12-07T05:00:20.250Z" }
```
```json
{ "active": false }
```
- Emitted to the whole call room after `RECORDING_STARTED` is committed (`active: true`, `startedAt` = when the SFU started) and after `RECORDING_STOPPED` is committed (`active: false`). A start and a stop for the same call arrive in order.
- Emitted to a socket that joins (or rejoins) while the call is `ONGOING`, with the current state, so a reconnecting app restores the badge without waiting for the next change.
- `startedAt` is ISO-8601 UTC; use it for a "recording since" label. `startedAt` is present only when `active` is `true`.
- Never sent with `active: true` when the caller `DECLINED`, when there is no consent yet, or when recording is turned off on the backend (`RECORDING_ENABLED=false`). In those cases the indicator stays off for the whole call.
- `RECORDING_STOPPED` is written when the SFU hands over the finished file (or reports it empty/failed), which is usually a few seconds **after** the call ended. A client that has already closed its call socket will not see that last `active: false`. Turn the indicator off when the call reaches a final status.

#### `caller_location` *(AGENT only)*
Where the caller is, as they last shared it with `POST /api/calls/:uuid/location` (see `docs/api-contract.md`):
```json
{
  "latitude": -6.202346,
  "longitude": 106.8186,
  "accuracy": 12.3,
  "capturedAt": "2026-12-07T05:00:00.000Z",
  "sharedAt": "2026-12-07T05:00:02.000Z"
}
```
- Sent only to the **call sockets** of the agent assigned to the call, once that agent has answered: never to an agent who rejected or missed the ring, the caller, the agent socket or the supervisor wallboard.
- Sent when the agent joins a call they have answered (covers a location shared in the queue, and reconnects), when they answer while the call socket is already open, and again on every new share. Nothing is sent while the call is only `RINGING`. The same position may arrive twice.
- `accuracy` is in metres, or `null` when the phone reported none. `capturedAt` is when the phone took the position (never later than the server's time), `sharedAt` when the server received it.
- Each event replaces the previous position. The last position stays stored on the call after it ends, but drop it from the screen when the call reaches a final status.

#### `producer_ready` *(Other side only)*
Emitted to the peer when the opposite side succeeds on `produce`:
```json
{ "role": "CALLER" }
```
When received, call `consume` on your `recv` transport (replacing any stale consumer if the peer reconnected and re-produced).

#### `peer_connection` *(CALLER & AGENT)*
Emitted whenever a side's signaling or media state changes (and on join for the other side if tracked):
```json
{
  "role": "CALLER",
  "signaling": "CONNECTED",
  "media": "CONNECTED"
}
```
- `signaling`: `"CONNECTED" | "DISCONNECTED"`
- `media`: `"UNKNOWN" | "CONNECTED" | "DISCONNECTED"`

#### `card_blocked` *(CALLER & AGENT)*
Live in-call action card pushed after Core Banking confirms a debit card block:
```json
{
  "maskedNumber": "5264 **** **** 1234",
  "blockRef": "BLK-20261207-0001",
  "blockedAt": "2026-12-07T05:02:15.000Z"
}
```

#### `ticket_created` *(CALLER & AGENT)*
Live in-call / wrap-up receipt pushed when a follow-up Mini-Ticket is created for this call:
```json
{
  "ticketNumber": "TKT-20261207-0042",
  "subject": "Penggantian Kartu Debit"
}
```

#### `server_shutdown` *(All sockets)*
Emitted right before a planned backend restart so clients can display *"Menyambung ulang..."* and immediately enter reconnect backoff:
```json
{ "reason": "shutdown" }
```

---

### B. Agent Socket Events

#### `agent_state`
Emitted on connect and on every availability transition (`OFFLINE`, `AVAILABLE`, `BUSY`, `WRAP_UP`, `AWAY`):
```json
{
  "availability": "AVAILABLE",
  "statusChangedAt": "2026-12-07T05:00:00.000Z"
}
```

#### `incoming_call`
Emitted when a call starts `RINGING` for this agent (and immediately on connect if a call is already ringing for them):
```json
{
  "call": { "...": "full staff CallResponse" },
  "context": {
    "txRef": "TRX-99812",
    "txType": "QRIS",
    "txStatus": "PENDING",
    "cardLast4": "1234"
  },
  "priority": true,
  "customer": {
    "cif": "1002003001",
    "fullName": "Budi Santoso",
    "phone": "08123456789"
  },
  "ringExpiresAt": "2026-12-07T05:00:30.000Z"
}
```
- `customer` is `null` for an unverified `GUEST` call (show `call.guestName` / `call.guestPhone` with the unverified warning banner; both are usually `null`, show "Tamu").
- `priority` is `true` for `BLOCK_CARD`, `FRAUD_REPORT` and `FAILED_TRANSACTION`.

#### `call_state`
Emitted to the agent socket for every state change of their ringing/assigned call — including `CANCELLED`, `REJECTED`, and `RING_TIMEOUT` (even after `agentId` is cleared to `null`) so the incoming-call ring modal closes immediately.

#### `hold_reminder`
Emitted to the agent socket (`agent:<staffId>`) every `CALL_HOLD_REMIND_SEC` (default `60 s`) while their `ONGOING` call remains on hold (the call never auto-resumes):
```json
{
  "callUuid": "01JEXAMPLECALLUUID00000001",
  "heldSec": 60
}
```


#### `server_shutdown`
Same `{ "reason": "shutdown" }` payload as call sockets.

---

## 5. Step-by-Step `mediasoup-client` Call Flow

Both sides follow the exact same mediasoup negotiation once `status === "ONGOING"`:

- **Caller (Mobile / React Native):**
  1. Call `POST /api/calls` → receive `{ uuid, status: "QUEUED", session }`.
  2. Connect Call Socket with `session.callToken` and render waiting room using `queue_position`.
  3. Wait for `call_state` with `status === "ONGOING"`, then run `startMedia(...)` below.
- **Agent (Web Browser):**
  1. Keep an Agent Socket open with the staff JWT; wait for `incoming_call`.
  2. Agent clicks **Answer** → `POST /api/calls/:uuid/answer` → receive `{ ...call, status: "ONGOING", session }`.
  3. Connect a Call Socket with `session.callToken` and immediately run `startMedia(...)` below.

### Complete `startMedia` Flow (Browser & React Native)

```ts
import { Device, type types as msTypes } from "mediasoup-client";
import type { Socket } from "socket.io-client";

async function startMedia(
  socket: Socket,
  iceServers: RTCIceServer[],
  localAudioTrack: MediaStreamTrack,
  onRemoteStream: (stream: MediaStream) => void,
  forceRelay = false,
) {
  // 1. Load mediasoup Device with the SFU router's RTP capabilities
  const { rtpCapabilities } = await emitAck<{ rtpCapabilities: msTypes.RtpCapabilities }>(
    socket,
    "get_rtp_capabilities",
  );
  const device = new Device();
  await device.load({ routerRtpCapabilities: rtpCapabilities });

  const iceTransportPolicy: RTCIceTransportPolicy = forceRelay ? "relay" : "all";

  // 2. Create SEND transport
  const sendParams = await emitAck<msTypes.TransportOptions>(socket, "create_transport", {
    direction: "send",
  });
  const sendTransport = device.createSendTransport({
    ...sendParams,
    iceServers,
    iceTransportPolicy,
  });

  sendTransport.on("connect", ({ dtlsParameters }, callback, errback) => {
    emitAck(socket, "connect_transport", { transportId: sendTransport.id, dtlsParameters })
      .then(() => callback())
      .catch(errback);
  });

  sendTransport.on("produce", ({ rtpParameters }, callback, errback) => {
    emitAck<{ producerId: string }>(socket, "produce", {
      transportId: sendTransport.id,
      rtpParameters,
    })
      .then(({ producerId }) => callback({ id: producerId }))
      .catch(errback);
  });

  // 3. Create RECV transport
  const recvParams = await emitAck<msTypes.TransportOptions>(socket, "create_transport", {
    direction: "recv",
  });
  const recvTransport = device.createRecvTransport({
    ...recvParams,
    iceServers,
    iceTransportPolicy,
  });

  recvTransport.on("connect", ({ dtlsParameters }, callback, errback) => {
    emitAck(socket, "connect_transport", { transportId: recvTransport.id, dtlsParameters })
      .then(() => callback())
      .catch(errback);
  });

  // 4. Consume helper (called immediately AND whenever peer emits `producer_ready`)
  let activeConsumer: msTypes.Consumer | null = null;

  async function tryConsume() {
    const { consumer: params } = await emitAck<{
      consumer: {
        id: string;
        producerId: string;
        kind: "audio";
        rtpParameters: msTypes.RtpParameters;
      } | null;
    }>(socket, "consume", {
      transportId: recvTransport.id,
      rtpCapabilities: device.rtpCapabilities,
    });
    if (!params) return; // Other side is not producing yet; wait for `producer_ready`

    activeConsumer?.close();
    activeConsumer = await recvTransport.consume(params);
    onRemoteStream(new MediaStream([activeConsumer.track]));

    // Consumers start paused on the SFU: resume now that the local track is attached
    await emitAck(socket, "resume_consumer", { consumerId: activeConsumer.id });
  }

  socket.on("producer_ready", () => {
    void tryConsume();
  });

  // 5. Monitor connection state & report DIRECT vs RELAY to backend
  sendTransport.on("connectionstatechange", async (state) => {
    if (state === "connected") {
      const candidateType = await detectCandidateType(sendTransport);
      await emitAck(socket, "media_connected", { candidateType });
    } else if (state === "disconnected" || state === "failed") {
      await emitAck(socket, "media_disconnected");
    }
  });

  // 6. Publish local microphone audio (Opus with FEC) & check if peer is already producing
  const producer = await sendTransport.produce({
    track: localAudioTrack,
    codecOptions: { opusDtx: true },
  });
  await tryConsume();

  return { device, sendTransport, recvTransport, producer, getConsumer: () => activeConsumer };
}

/** Inspects WebRTC stats to classify the active route as DIRECT (host/srflx/prflx) or RELAY (coturn). */
async function detectCandidateType(transport: msTypes.Transport): Promise<"DIRECT" | "RELAY"> {
  const stats = await transport.getStats();
  const candidates = new Map<string, { candidateType?: string }>();
  let nominatedPair: { localCandidateId?: string; remoteCandidateId?: string } | null = null;

  stats.forEach((report) => {
    if (report.type === "local-candidate" || report.type === "remote-candidate") {
      candidates.set(report.id, report);
    } else if (report.type === "candidate-pair" && report.state === "succeeded" && report.nominated) {
      nominatedPair = report;
    }
  });

  if (!nominatedPair) return "DIRECT";
  const local = nominatedPair.localCandidateId ? candidates.get(nominatedPair.localCandidateId) : undefined;
  const remote = nominatedPair.remoteCandidateId ? candidates.get(nominatedPair.remoteCandidateId) : undefined;
  // Behind symmetric NAT a TURN-relayed candidate may appear as `prflx` while keeping `relayProtocol` set.
  const isRelay = local?.candidateType === "relay" || Boolean(local?.relayProtocol) || remote?.candidateType === "relay";
  return isRelay ? "RELAY" : "DIRECT";
}
```

> **React Native note:** Call `registerGlobals()` from `react-native-webrtc` before constructing `new Device()`, and use an iOS CallKit / Android foreground audio service so OS backgrounding does not suspend WebRTC RTP.

---

## 6. Reconnect Matrix & Recovery (PRD §4.4.C)

Signaling (Socket.IO) and Media (WebRTC RTP to SFU) are tracked independently. The server enforces a **45-second grace period** (`session.reconnect.graceSec`) once a side has joined a call socket. Recommended client retry delays are **`[2000, 5000, 10000]` ms** (`session.reconnect.retryDelaysMs`).

| Case | Scenario | Client Action | Server Action |
| --- | --- | --- | --- |
| **1** | **Socket drops, audio stays up** | Keep WebRTC transports untouched so voice continues uninterrupted. Reconnect Socket.IO with backoff (`2s`, `5s`, `10s`). If `callToken` is near/past `expiresAt`, call `POST /api/calls/:uuid/session` first. | Logs `SIGNALING_DISCONNECTED`, arms 45 s timer, notifies peer via `peer_connection`. If socket returns in time, logs `SIGNALING_RECONNECTED` and resyncs `call_state` + consent. If timer expires while the SFU still sees audio flowing, grants another 45 s grace period. |
| **2** | **Audio drops, socket stays up** | Show *"Menyambung ulang audio..."*. Emit `media_disconnected`. Attempt `restart_ice` on affected transport(s): `const { iceParameters } = await emitAck(socket, "restart_ice", { transportId }); await transport.restartIce({ iceParameters });`. If direct ICE fails again (e.g., restrictive Wi-Fi/CGNAT), recreate transports with `iceTransportPolicy: "relay"` (forcing `coturn`). Once connected, emit `media_connected { candidateType }`. | Logs `MEDIA_DISCONNECTED`, arms 45 s timer, notifies peer via `peer_connection`. On `media_connected`, logs `MEDIA_RECONNECTED` with updated `DIRECT`/`RELAY` candidate type and cancels timer. |
| **3** | **Both socket & audio drop** (e.g., Wi-Fi ↔ 4G handover) | **Step 1:** Reconnect Socket.IO first (refreshing session via `POST /api/calls/:uuid/session` if needed). **Step 2:** Re-run `restart_ice` (or recreate `send`/`recv` transports if the transport cannot recover; recreating automatically replaces the old SFU transport and triggers `producer_ready` for the peer). | Holds the call open for 45 s. If grace expires while media is down (or SFU reports peer disconnected), transitions call to `FAILED` (`ended_by = "SYSTEM"`), closes the SFU room, and releases the agent. |
| **4** | **Dropped while `QUEUED`/`RINGING`** | Reconnect Socket.IO (or rejoin via `POST /api/calls/:uuid/session` when `POST /api/calls` returns `409` with `details.activeCallUuid`). | No disconnect is recorded while waiting. If the call transitions to `ONGOING` while that side is still disconnected, the 45 s grace timer starts immediately upon `ANSWERED`. |

### Handling SFU Restart (`NOT_FOUND` on Media Event)
If a media event (`create_transport`, `connect_transport`, `restart_ice`, `produce`, `consume`, `resume_consumer`) returns `error.code === "NOT_FOUND"` while `call_state.status === "ONGOING"`, the SFU room was restarted. Close local transports and re-run `startMedia(...)` starting from `get_rtp_capabilities` (which opens a fresh SFU room).

### Token & TURN Credential Renewal
- If a call approaches `session.expiresAt` or `session.iceExpiresAt` (default 1 hour), call `POST /api/calls/:uuid/session` to get fresh `callToken` and `iceServers` before reconnecting or restarting ICE.

---

## 7. Recording Consent Flow ("Tombol 1" — PRD §4.4.B)

1. When an agent answers (`ANSWERED`), the server emits `consent_prompt` to the **`CALLER`** socket only:
   `{ textVersion, textBody, textHash, nonce }`.
2. Mobile UI displays `textBody` with **"Setuju (Tombol 1)"** and **"Tolak"** buttons.
3. Customer taps a choice; app emits:
   ```ts
   await emitAck<{ decision: "GIVEN" | "DECLINED" }>(socket, "consent", {
     callUuid,
     decision: "GIVEN", // or "DECLINED"
     textVersion: prompt.textVersion,
     nonce: prompt.nonce,
     deviceInfo: "wondr-ios/3.4.0", // optional, max 200 chars
   });
   ```
4. The server validates the stateless HMAC `nonce`, persists `RECORDING_CONSENT` + `CALL_EVENT` (`RECORDING_CONSENT_GIVEN` or `RECORDING_CONSENT_DECLINED`) in one transaction, replies `{ ok: true, data: { decision } }`, and broadcasts `consent_recorded { decision }` to **both** Caller and Agent.
5. **Recording starts (GIVEN only, `RECORDING_ENABLED=true`).** *After* the consent commit, the backend arms the SFU room for this consent (`PUT /rooms/:uuid/recording`). Once the SFU confirms, the backend commits `RECORDING_STARTED` and emits `recording_state { active: true, startedAt }` to **both** the `CALLER` and the `AGENT` sockets. Both apps light the REC indicator now, not on `consent_recorded`. The SFU records each side as its own channel (caller left, agent right); a producer that is renewed after a reconnect keeps recording. If arming fails (SFU down), the call goes on unrecorded for now: a backend sweep re-arms calls that have a `GIVEN` consent but no `RECORDING_STARTED` after 10 s (each sweep tick, `CALL_SWEEP_INTERVAL_MS`) while the call is `ONGOING`, and `recording_state` follows when it succeeds.
6. **Recording stops.** When the call ends (either side, or `FAILED` after the reconnect grace), the SFU closes the room, merges the file and delivers it to the backend over the internal network. The backend encrypts and stores it, then commits `CALL_RECORDING` + `RECORDING_STOPPED` (`detail` `result=STORED`, or `EMPTY` / `FAILED`) and emits `recording_state { active: false }` to whoever is still connected to the call room. This usually happens a few seconds after the call ended, so clients also turn the indicator off on the final `call_state`. Supervisors find the recording under `GET /api/recordings` (see `docs/api-contract.md` §Call Recordings).
7. **Important guarantees:**
   - Submitting a second decision returns `409 CONFLICT`.
   - **`DECLINED` never ends the call.** The voice conversation continues normally, unrecorded: no `RECORDING_STARTED`, no `recording_state { active: true }`, no `CALL_RECORDING` row.
   - Nothing is recorded without a committed `GIVEN` consent: the SFU refuses to arm a room without a consent id, and the backend refuses a file whose consent is not `GIVEN` for that call.
   - If the caller reconnects mid-call before answering, the server pushes a fresh `consent_prompt`; if already answered, it pushes `consent_recorded`. Both sides also get the current `recording_state` on (re)join while `ONGOING`.

---

## 8. Error Codes & Rate Limits

### Rate Limits

| Scope | Default Limit | Behaviour When Exceeded |
| --- | --- | --- |
| **Handshake (per client IP)** | `300` connections / `15 min` (`RATE_LIMIT_SIGNALING_HANDSHAKE_PER_IP`, respects `TRUST_PROXY_HOPS`) | Rejected in `io.use` with `connect_error.data = { code: "RATE_LIMITED", retryAfterSec }` |
| **Events (per connected call socket)** | `120` events / `60 s` | Ack receives `{ ok: false, error: { code: "RATE_LIMITED", message: "Too many events, slow down" } }` |

### Error Code Reference

| Code | Where | Meaning |
| --- | --- | --- |
| `UNAUTHORIZED` | Handshake | Missing, malformed, expired, or wrong-kind token (e.g., guest token, token in query string, or deactivated staff). |
| `FORBIDDEN` | Handshake / `consent` | Non-`AGENT` staff token on agent socket; `AGENT` attempting `consent`; mismatched `callUuid` in `consent`. |
| `NOT_FOUND` | Handshake / Media events | Unknown call, call not owned by this caller/agent, or unknown SFU room/transport/consumer (restart from `get_rtp_capabilities` if `ONGOING`). |
| `CONFLICT` | Handshake / Media / `consent` | Call is not `ONGOING`, call finished past the 60 s linger window, duplicate consent submission, or incompatible `rtpCapabilities`. |
| `VALIDATION_ERROR` | Any call event | Payload failed zod schema validation (missing required field, wrong enum value, etc.). |
| `BAD_REQUEST` | Media / `consent` | Invalid consent nonce or unknown `textVersion`, or malformed WebRTC parameters rejected by the SFU. |
| `RATE_LIMITED` | Handshake / Any call event | Connection or per-socket event quota exceeded; back off before retrying. |
| `SERVICE_UNAVAILABLE` | Media events | SFU control API is unreachable or timed out. |
| `INTERNAL_ERROR` | Handshake / Any call event | Unexpected server error (details are logged server-side and never exposed to clients). |
