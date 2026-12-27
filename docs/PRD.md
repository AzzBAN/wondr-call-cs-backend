# Product Requirements Document (PRD): wondr In-App Call Center & Mini-Ticket System

| Metadata | Detail |
| --- | --- |
| **Product Name** | wondr Care — In-App VoIP Call Center & Case Follow-Up Module |
| **Host Ecosystem** | **wondr by BNI** (Mobile App Module) & **wondr CS Workspace** (Staff Web App) |
| **Primary References** | [`db/docs/db-spec.md`](../db/docs/db-spec.md), [`docs/Arsitektur Sistem In-App VoIP Call Center.pdf`](./Arsitektur%20Sistem%20In-App%20VoIP%20Call%20Center.pdf), [`coturn/README.md`](../coturn/README.md), [`db/docs/product-brief.md`](../db/docs/product-brief.md) |
| **Target Platforms** | iOS & Android (React Native + `react-native-webrtc`), Web Desktop (Browser WebRTC + Socket.IO + SSE) |
| **Database & Stack** | Oracle (`CS_APP` & `WONDR_CORE`/`CB_*`), Express 5 on Bun, Socket.IO, `mediasoup`/`Janus` (SFU), `coturn`, plus `Redis` & `Kafka` (Scale Stage) |
| **Status / Version** | v1.1 · Aligned with VoIP SFU Architecture PDF + `db-spec.md` + Mini-Ticket Extension |

---

## 1. Executive Summary & Product Vision

### 1.1 Problem Statement
Customers of **wondr by BNI** frequently need immediate human assistance during high-stress banking moments—such as being locked out of login, losing a debit card, spotting unauthorized transactions, or experiencing a failed transfer. Traditional PSTN call centers create major friction:
1. **Cost & Context Loss:** Customers must exit the wondr app and spend cellular voice credit (*pulsa*), losing their login state and transaction context.
2. **Locked-Out Customers:** Customers experiencing login failures cannot use authenticated in-app chat/help tools, yet urgently need identity-verified assistance.
3. **Redundant Verification:** Logged-in customers are forced to repeat basic identity checks that their active session already proves.
4. **Post-Call Blind Spot:** Complex banking issues (fraud investigations, transaction disputes, manual login/device resets, card replacements) cannot be completed during a 5-minute voice call, leaving customers anxious with no in-app visibility into follow-up progress.

### 1.2 Product Vision
Build **wondr Care**, an embedded **In-App VoIP Call Center & Mini-Ticket Follow-Up System** consisting of:
- **wondr Mobile Module (Customer):** Zero-*pulsa* WebRTC voice calling supporting both **Guest Mode** (pre-login help) and **Authenticated Mode** (one-tap pre-verified calling), paired with a lightweight **Mini-Ticket Progress Tracker** so customers can monitor unresolved issues to completion.
- **wondr CS Web Workspace (Bank Staff):** Role-tailored web portal for **Agents** (softphone, priority screen-pop, zero-knowledge Core Banking verification, instant card blocking, ticket creation), **Supervisors** (live queue wallboard, SLA monitoring, QA recording/feedback review, ticket escalations), and **Admins** (staff provisioning, compliance auditing, system health).

### 1.3 Success Metrics (KPIs)
| Metric | Target | Data Source in DB |
| --- | --- | --- |
| **Emergency Queue Speed of Answer (ASA)** | `< 30 seconds` for `BLOCK_CARD`, `FRAUD_REPORT` & `FAILED_TRANSACTION` | `CALL_SESSION` (`answered_at - queued_at`) |
| **Standard Queue Speed of Answer (ASA)** | `< 2 minutes` for `LOGIN_ISSUE` & `GENERAL` | `CALL_SESSION` (`answered_at - queued_at`) |
| **Call Completion Rate** | `> 92%` (`ENDED` vs `MISSED` + `FAILED`) | `CALL_SESSION.status` |
| **Call Audio Reliability** | `< 2%` dropped calls (`FAILED`); `< 5%` packet loss | `CALL_SESSION.status`, `CALL_QUALITY` |
| **Post-Call CSAT** | `>= 4.5 / 5.0` average star rating | `CALL_FEEDBACK.rating` |
| **Ticket SLA Resolution Rate** | `> 95%` resolved within category SLA target | `TICKET` (`resolved_at <= sla_due_at`) |
| **Compliance & Audit Integrity** | `0` rows in business-rule violation view | `CS_CEK_VALIDASI` (`05-laporan.sql`) |

---

## 2. System Boundary, VoIP Architecture & Spec Reconciliation

### 2.1 End-to-End Architecture (`db-spec.md` + `Arsitektur Sistem In-App VoIP Call Center.pdf`)

Following `db-spec.md` §1 and `Arsitektur Sistem In-App VoIP Call Center.pdf` (Pages 3–6), the platform separates **Signaling/API traffic** (routed via HTTPS/WSS Load Balancer with sticky sessions) from **WebRTC Audio Media** (routed directly—or via `coturn` NAT relay—to a dedicated **SFU Media Server** so server-side recording can be toggled immediately upon customer consent without renegotiating protocols):

```mermaid
flowchart TB
  subgraph Clients["Clients"]
    M_App["wondr Mobile App (React Native + WebRTC + Socket.IO)"]
    W_Agent["Agent Web App (Browser WebRTC + Socket.IO)"]
    W_Sup["Supervisor Wallboard (Web + Read-Only SSE)"]
    W_Admin["Admin & Case Portal (Web REST)"]
  end

  subgraph Edge["Edge & NAT Traversal"]
    LB["Load Balancer / Reverse Proxy (TLS + Sticky Session WSS)"]
    TURN["coturn STUN/TURN (UDP/TCP 3478, TURNS 5349 / 443)"]
  end

  subgraph MediaLayer["Dedicated Media Zone (High Sensitivity)"]
    SFU["Media Server SFU (mediasoup / Janus Cluster)"]
    ObjStore[("Encrypted Object Storage (Audio Recordings)")]
  end

  subgraph CoreCS["CS Core Services (Bun / Node.js)"]
    API["API Backend (Session, Guest JWT, TURN HMAC, Tickets)"]
    Sig["Signaling Server (Socket.IO Room per call_uuid)"]
    Queue["Queue & Routing (Priority + Idle Agent Dispatch)"]
    SSE["SSE Gateway (Real-Time Supervisor Stream)"]
  end

  subgraph DataLayer["Data & Event Layer"]
    DB_CS[("Oracle CS_APP (Calls, Events, Consent, Tickets, Staff)")]
    Redis[("Redis (Queue Sorted-Set, Live Agent State, Socket Pub/Sub)")]
    Kafka[["Kafka Event Bus (Optional MVP -> Production Consumers)"]]
  end

  subgraph BankCore["Wondr Core Service (Bounded Context)"]
    WAuth["Wondr Auth (/wondr/auth/** + JWKS)"]
    CB["Core Banking API (/mb/customers/verify, /mb/cards/**)"]
    DB_Core[("Oracle WONDR_CORE / CB_* (Customer, Account, Card, RefreshToken)")]
  end

  M_App -->|HTTPS / WSS| LB
  W_Agent -->|HTTPS / WSS| LB
  W_Sup -->|HTTPS SSE| LB
  W_Admin -->|HTTPS REST| LB
  LB --> API
  LB --> Sig
  LB --> SSE

  M_App -.->|"Direct RTP or via coturn"| TURN
  W_Agent -.->|"Direct RTP or via coturn"| TURN
  M_App <==>|"WebRTC Audio (DTLS-SRTP)"| SFU
  W_Agent <==>|"WebRTC Audio (DTLS-SRTP)"| SFU
  TURN <==>|"Relay RTP"| SFU
  API -->|"Start/Stop Record (post-consent)"| SFU
  SFU -->|"Encrypted Audio + Checksum"| ObjStore

  API --- DB_CS
  Sig --- Redis
  Queue --- Redis
  Queue --- DB_CS
  API --> Kafka
  Sig --> Kafka
  Kafka --> SSE

  M_App -->|Login / Refresh| WAuth
  API -->|JWKS Verify| WAuth
  API -->|X-API-Key / mTLS| CB
  WAuth --- DB_Core
  CB --- DB_Core
```

> [!IMPORTANT]
> **Strict Privacy & Media Security Boundary (`db-spec.md` §15, §17 & Architecture PDF Page 10):**
> 1. `CS_APP` never stores customer passwords, PINs, OTPs, CVVs, full 16-digit card numbers, birth dates, or mother's maiden names.
> 2. WebRTC audio is encrypted in transit (`DTLS-SRTP`), bypassed around the HTTP Load Balancer, and decrypted **only** inside the isolated SFU Media Server when recording is explicitly consented to (`RECORDING_CONSENT.decision = 'GIVEN'`). End-to-End Encryption (Insertable Streams) is intentionally omitted so server-side compliance recording works on the SFU.
> 3. **As built (recording):** the SFU never talks to object storage. It records each leg, merges one Ogg Opus file (stereo by default; `SFU_RECORDING_CHANNELS`: `stereo` | `mono` | `blend`) and hands it to the CS Backend over the internal network (`POST /internal/sfu/recordings/:uuid`, `X-Api-Key`). The **backend owns storage and encryption**: it seals the file with AES-256-GCM (`WREC1` envelope) before it reaches the RustFS bucket, and decrypts only for audited playback. Setup and operations: [`docs/rustfs-setup.md`](rustfs-setup.md).

### 2.2 Adjustments & Reconciliation Matrix (`db-spec.md` vs VoIP Architecture PDF)

Because `db-spec.md` was authored for the Oracle database schema (`CS_APP`) while `Arsitektur Sistem In-App VoIP Call Center.pdf` defines the distributed VoIP runtime, **8 concrete adjustments** harmonize both documents cleanly:

| # | Area | `db-spec.md` / Current Repo | VoIP Architecture PDF | Harmonized PRD Decision / Adjustment |
| --- | --- | --- | --- | --- |
| **1** | **Media Topology & Recording Source** | Assumes P2P/TURN audio; `CALL_RECORDING.uploaded_by` is `NOT NULL FK -> AGENT` (browser upload). | **All audio always traverses SFU (`mediasoup`/`Janus`)** from second 0; SFU records both legs & uploads to Object Storage. | Adopt **2-leg SFU topology** (`Caller <-> SFU <-> Agent`, `coturn` for NAT fallback). Make `CALL_RECORDING.uploaded_by` **nullable** and add `consent_id`, `checksum`, `started_at`, `stopped_at`. |
| **2** | **Recording Consent ("Tombol 1")** | Passive pre-call text notice only; no consent table. | **Active Button 1 consent** over Socket.IO (`consent` + one-time `nonce` + versioned `ConsentText` hash). **Declining continues call unrecorded.** | Add **`CONSENT_TEXT`** and **`RECORDING_CONSENT`** tables. SFU recording **cannot start** until `recording_consent_given` commits to DB. Declining (`DECLINED`) allows the call to proceed without recording. |
| **3** | **DB, Queue & Event Bus** | **Oracle** (`CS_APP`) for relational data, SQL queue dispatch, and `AGENT.availability`. | Assumes **PostgreSQL** + **Redis** (sorted-set queue, live agent state, Socket.IO adapter) + **Kafka** (event bus, optional in Stage 1). | Keep **Oracle (`CS_APP`)** as the persistent relational & append-only event store (replacing PostgreSQL). Run **2 stages**: Stage 1 uses Oracle dispatch + in-process SSE; Stage 2 adds **Redis (`Bun.redis`)** for high-speed queue/agent presence/Socket.IO pub-sub and **Kafka** for multi-consumer fan-out. |
| **4** | **Agent Statuses & No-Answer (`RING_TIMEOUT`)** | 4 statuses (`OFFLINE`, `AVAILABLE`, `BUSY`, `AWAY`). Rule #15 frees agent back to `AVAILABLE`. | 5 statuses (`online`, `busy`, `wrap-up`, `break`, `offline`) + `AgentStatusLog`. **Unresponsive agent marked unavailable (`AWAY`)**, call returns to original queue spot. | Add **`WRAP_UP`** to `AGENT.availability` (+ optional `AGENT_STATUS_LOG`). Adjust Rule #11/#15: on **`RING_TIMEOUT`**, call returns to its original `queued_at` position AND the non-answering agent moves to **`AWAY`** (not `AVAILABLE`, preventing infinite ring loops). |
| **5** | **Signaling vs Media Reconnect** | Single coarse `RECONNECTED` / `FAILED` event in `CALL_EVENT`. | **Separate Signaling (WSS) & Media (ICE/RTP) tracking** with a 4-case recovery matrix, grace period, and `candidate_type` (`direct` vs `relay`). | Adopt the **4-case reconnect matrix** (Socket-only drop, Media-only ICE restart → TURN fallback, Both drop → Socket first then Media within `45s` grace period) and log `candidate_type` (`host`/`srflx` vs `relay`). |
| **6** | **Call Signaling Token (`SessionToken`)** | Uses 15m Wondr JWT or 15m Guest JWT directly. | `POST /api/calls` returns a **short-lived call-scoped token** bound to `(call_id, role, device_id)` + ephemeral TURN credentials for Socket.IO handshake. | Issue a stateless **Call Signaling JWT** (bound to `call_uuid`, `role`, `device_id`) + HMAC-SHA1 `coturn` credentials (`TURN_SECRET`, `coturn/README.md`) when creating/answering a call; never expose Core Banking tokens over WS frames. |
| **7** | **Supervisor Dashboard Transport** | General staff dashboard. | **Read-only one-way SSE** (`Dashboard Supervisor`) separated from bidirectional Agent Socket.IO. | Deliver the **Supervisor Live Wallboard** strictly via **read-only SSE (`GET /api/dashboard/stream`)**, while Ticket Escalation, Callback actions, and QA playback use authenticated REST APIs. |
| **8** | **Post-Call Follow-Up** | Call ends at `ENDED` with `agent_notes` only. | Focused on live VoIP call lifecycle. | Add the **Mini-Ticket System (`TICKET` + `TICKET_EVENT`)** linked to `CALL_SESSION` & `CUSTOMER` so unresolved banking cases have transparent customer tracking. |

---

## 3. User Personas & Role Matrix

### 3.1 Personas
1. **Authenticated Customer (`caller_type = 'AUTHENTICATED'`):** Active wondr user who is already logged in (`verification_status = 'LOGGED_IN'`). Calls regarding failed transactions, general banking questions, or card blocking, and tracks follow-up tickets directly in wondr.
2. **Guest Customer (`caller_type = 'GUEST'`):** Customer locked out of wondr (forgot credentials, new/lost phone, blocked access) or urgently reporting a lost card/fraud from the login screen (`verification_status = 'UNVERIFIED'` initially). Must pass verbal Core Banking verification (`VERIFIED`) before any account-protective action or account-linked ticket is executed.
3. **CS Agent (`STAFF_USER.role = 'AGENT'`):** Frontline call handler with an `AGENT` profile (`employee_code`, `availability`). Answers queued calls, verifies guest callers, executes protective Core Banking actions, logs call notes, and creates/updates follow-up tickets.
4. **CS Supervisor (`STAFF_USER.role = 'SUPERVISOR'`):** Floor operations & quality lead. Monitors real-time queue SLAs and agent states, handles escalated/overdue tickets, reviews `VERIFICATION_FAILED` fraud alerts, listens to `CALL_RECORDING`s, and manages callback recovery for `MISSED`/`FAILED` calls.
5. **CS Admin (`STAFF_USER.role = 'ADMIN'`):** Platform administrator. Manages staff accounts (`STAFF_USER` + `AGENT`), system timeouts/rate-limits, data integrity checks (`CS_CEK_VALIDASI`), and compliance audit exports.

> [!NOTE]
> **Schema Alignment for `SUPERVISOR` Role:** In `db-spec.md` (`V1__init.sql`), `STAFF_USER.role` constrains values to `('AGENT', 'ADMIN')`. To support dedicated Supervisor workflows cleanly, Migration `V3` extends `ck_staff_user_role` and `ck_event_actor_type` to include `'SUPERVISOR'` (without an `AGENT` row, keeping Business Rule #10 intact: only `role = 'AGENT'` has an `AGENT` availability profile). If DDL V1 must remain untouched for legacy grading scripts, Supervisor dashboards can also be permission-granted to `ADMIN`.

### 3.2 Role-Based Access Control (RBAC) Matrix
| Capability | Mobile: Guest | Mobile: Auth | Web: Agent | Web: Supervisor | Web: Admin |
| --- | :---: | :---: | :---: | :---: | :---: |
| Initiate In-App VoIP Call | ✅ (Guest JWT) | ✅ (Wondr JWT) | ❌ | ❌ | ❌ |
| View Live Queue Position & Cancel Call | ✅ (Own call) | ✅ (Own call) | ❌ | ✅ (All calls) | ✅ (Read-only) |
| Submit Post-Call Rating (`CALL_FEEDBACK`) | ✅ (Own `ENDED`) | ✅ (Own `ENDED`) | ❌ | ❌ | ❌ |
| View Own Call History & Ticket Progress | 🔍 (By Ref + Phone) | ✅ (Full CIF list) | ❌ | ❌ | ❌ |
| Set Agent Availability (`AVAILABLE`/`AWAY`/`OFFLINE`) | ❌ | ❌ | ✅ | ❌ | ❌ |
| Receive & Handle Calls (`ANSWER`/`REJECT`/`END`) | ❌ | ❌ | ✅ | ❌ | ❌ |
| Verify Guest Identity (`/mb/customers/verify`) | ❌ | ❌ | ✅ | ❌ | ❌ |
| Protective Actions (Block Card, Report Fraud) | ❌ | ❌ | ✅ (Active call) | 🔍 (Audit view) | ❌ |
| Create & Update Follow-Up Mini-Tickets | ❌ | 💬 (Reply info) | ✅ | ✅ (All + Assign) | 🔍 (Audit view) |
| Live Queue Wallboard, SLA Alerts & Callbacks | ❌ | ❌ | 🔍 (Own stats) | ✅ (Full control) | ✅ |
| Browse `CALL_RECORDING`s: list, metadata, event timeline & access log (`RECORDING_ACCESS`) | ❌ | ❌ | ❌ | ✅ | 🔍 (Compliance view, no audio) |
| Listen to `CALL_RECORDING` (audited playback link) & QA Telemetry | ❌ | ❌ | ❌ | ✅ (Audited) | ❌ (`403`) |
| Manage Staff/Agent Accounts (`STAFF_USER`) | ❌ | ❌ | ❌ | ❌ | ✅ |
| Compliance Views (`CS_CEK_VALIDASI`) & Config | ❌ | ❌ | ❌ | 🔍 | ✅ |

---

## 4. Mobile App Features (wondr Customer Module)

The Mobile module focuses on **frictionless call initiation**, **transparent queue/call states**, and **self-service visibility into post-call follow-ups** across both Guest and Authenticated modes.

### 4.1 Entry Points & Dual Calling Modes (`db-spec.md` §5, §8, §9)

#### A. Guest Mode (Pre-Login Initiation)
- **Trigger:** **"Pusat Bantuan / Hubungi CS"** button accessible directly on the wondr Login / Welcome screen and Forgot Password error modals.
- **One Tap, No Form:** The guest types nothing before the call. Each `call_reason` is its own button, and tapping it starts the call:
  - `LOGIN_ISSUE` (*Kendala Login / Akun Terkunci*)
  - `BLOCK_CARD` (*Blokir Kartu Hilang/Tertelan* — **Priority Queue**)
  - `FRAUD_REPORT` (*Laporan Indikasi Penipuan/Fraud* — **Priority Queue**)
  - `FAILED_TRANSACTION` (*Gagal Transaksi* — **Priority Queue**)
  - `GENERAL` (*Pertanyaan Umum*)
- **Security & Session Flow:**
  - App sends only `device_id` to `POST /api/guest/session`, then `call_reason` to `POST /api/calls`. `guest_name` (max 100 chars) and `guest_phone` (max 20 chars) are still accepted but optional; without a name the Agent sees *"Tamu"*.
  - A phone number is asked for only when it is needed: by the app on **"Minta Dihubungi Kembali"**, or by the Agent during the call, who enters it as `contactPhone` on the follow-up ticket.
  - Backend enforces strict rate limiting per `device_id` and IP (plus Play Integrity / App Attest in production) and issues a **15-minute single-call `GUEST` JWT**.
  - `CALL_SESSION` starts with `caller_type = 'GUEST'`, `verification_status = 'UNVERIFIED'`, `customer_id = NULL`.

#### B. Authenticated Mode (Logged-In Initiation)
- **Trigger:**
  1. **wondr Help Center ("Hubungi wondr Care")** inside the logged-in app.
  2. **Contextual Help Button** on a specific Transaction Receipt (e.g., failed transfer/QRIS) or Debit Card screen, pre-selecting `call_reason` (`BLOCK_CARD`, `FRAUD_REPORT`, `FAILED_TRANSACTION`, `GENERAL`) and passing non-sensitive context metadata.
- **Session Flow:**
  - Uses customer's active Wondr RS256 Access Token (`15m`, rotated seamlessly via `POST /wondr/auth/refresh` using Keychain-stored `REFRESH_TOKEN`).
  - Backend validates JWT via Wondr JWKS (`GET /wondr/.well-known/jwks.json`), extracts `cif`, `sub` (`wondr_user_id`), `name`, `phone`, `device_id`, upserts `CS_APP.CUSTOMER`, and creates `CALL_SESSION` with `caller_type = 'AUTHENTICATED'` and `verification_status = 'LOGGED_IN'`.
  - **Zero Redundant Verification:** Customer skips basic verbal identity questions because authentication is cryptographically proven.

### 4.2 Pre-Call Security Check & Call Session Handshake (`db-spec.md` §17 + PDF Page 6)
1. **Pre-Call Readiness Sheet:**
   - **Anti-Fraud Reminder:** *"Petugas BNI tidak pernah meminta PIN, Password, CVV, atau kode OTP Anda."*
   - **Microphone Permission & Network Estimate:** Verifies mic access and shows current network (`Wi-Fi` / `Seluler`) with estimated audio quota (`~0.6 MB/menit`, zero cellular *pulsa*).
   - **Active Call Guard (Rule #1):** If the customer or `device_id` already has an active call (`QUEUED`, `RINGING`, `ONGOING`), backend returns HTTP `409` and the app offers to **rejoin** that session.
2. **Session Creation & Scoped Credentials (`POST /api/calls`):**
   - Backend creates `CALL_SESSION` (`call_uuid`), logs `CREATED`/`QUEUED`, and returns:
     - `callUuid`
     - Short-lived **Call Signaling Token (`callToken`)** bound strictly to `(call_uuid, role='CALLER', device_id)` for the Socket.IO WSS handshake (`SessionToken` model).
     - Time-limited **ICE / `coturn` Credentials** (`username = "<expiryUnix>:<userId>"`, `credential = base64(HMAC-SHA1(TURN_SECRET, username))`, `coturn` ports `3478` UDP/TCP and `5349`/`443` TURNS per [`coturn/README.md`](../coturn/README.md)).
   - App connects to Socket.IO (`WSS`), authenticates via `callToken` during handshake, and joins room `call_uuid`.

### 4.3 Smart Priority Waiting Room (`QUEUED` & `RINGING`)
- **Live Queue Position:** Receives Socket.IO room updates (backed by `GET /api/calls/{uuid}/queue-position` / Redis sorted-set) showing *"Anda berada di antrean ke-2"*.
- **Emergency Fast-Track Badge:** If `call_reason` is `BLOCK_CARD`, `FRAUD_REPORT` or `FAILED_TRANSACTION`, displays *"Panggilan Prioritas Darurat — Menghubungkan ke Agen Tercepat"* (Rule #13).
- **Caller Cancellation:** Customer can tap **"Batalkan Panggilan"** anytime before pickup (`POST /api/calls/{uuid}/cancel` → `status = 'CANCELLED'`, `ended_by = 'CALLER'`).
- **Queue Timeout Recovery (`MISSED`):** If wait time exceeds **3 min (Emergency)** or **5 min (Standard)** without an available agent, status transitions to `MISSED` and the app offers:
  1. **"Coba Hubungi Lagi"** (one-tap retry), or
  2. **"Minta Dihubungi Kembali"** (creates a callback request / follow-up ticket using `CUSTOMER.phone` or `guest_phone`; the app asks for a number when neither is known).

### 4.4 Active In-Call VoIP, "Tombol 1" Recording Consent & Reconnect Matrix (`ONGOING`)

#### A. Two-Leg SFU Media Negotiation & Candidate Detection
- Both the Customer app and Agent browser establish independent WebRTC (`DTLS-SRTP`) audio connections to the **SFU Media Server (`mediasoup` / `Janus`)**—never P2P directly between customer and agent—allowing recording to be switched on seamlessly mid-call without renegotiating codecs or transports.
- ICE attempts direct connection (`host` / `srflx`) to the SFU first and falls back to `coturn` (`relay`) when UDP/NAT is blocked (e.g., corporate Wi-Fi or carrier CGNAT).
- Client inspects `RTCPeerConnection.getStats()` to detect the active candidate pair (`DIRECT` vs `RELAY`) and emits `media_connected` over Socket.IO.

#### B. Active In-Call Recording Consent Flow ("Tombol 1" — PDF Pages 7–8)
In compliance with UU PDP (UU 27/2022) and `Arsitektur Sistem In-App VoIP Call Center.pdf`:
1. **Prompt Display:** The mobile call screen displays the active versioned `ConsentText` (e.g., `v1.0`: *"Tekan 1 / Setuju untuk mengizinkan perekaman panggilan demi keamanan & kualitas layanan BNI"*) along with a one-time server `nonce`.
2. **Customer Action ("Tombol 1" Setuju vs Tolak):**
   - **Approve (Button 1):** App emits Socket.IO `consent` message (`{ callUuid, decision: "GIVEN", textVersion, nonce }`).
   - Signaling server validates `callToken`, caller membership in `call_uuid`, and single-use `nonce`.
   - Backend persists `RECORDING_CONSENT` (`decision = 'GIVEN'`, `text_version`, `text_hash`, current `verification_status`, `device_info`, `ip`, `server_ts`) and `CALL_EVENT` (`RECORDING_CONSENT_GIVEN`).
   - **Strict Ordering Invariant:** *Only after* the database write succeeds does Backend instruct the SFU Media Server to start recording. Once SFU confirms, Backend logs `RECORDING_STARTED` and lights up the **Recording Indicator** on both Agent and Customer screens.
   - **Decline:** App emits `decision: "DECLINED"`. Backend logs `RECORDING_CONSENT_DECLINED` in `RECORDING_CONSENT` / `CALL_EVENT`, **never triggers SFU recording, and continues the voice call normally** so the customer still receives banking help!

#### C. Separate Signaling vs Media Disconnect & Reconnect Matrix (PDF Pages 9–10)
Because Mobile apps frequently switch between Wi-Fi and Cellular or enter background mode, **Signaling (Socket.IO WSS)** and **Media (WebRTC RTP)** are monitored and recovered independently:

| Failure Scenario | Mobile / Web Client Behavior | Backend / SFU Server Behavior |
| --- | --- | --- |
| **1. Socket drops, Media alive** | Voice conversation continues uninterrupted. Socket.IO reconnects with exponential backoff and rejoins room `call_uuid`. | Pushes latest call/consent state upon rejoin; records `SIGNALING_DISCONNECTED` & `SIGNALING_RECONNECTED`. |
| **2. Media drops, Socket alive** | Displays *"Menyambung ulang audio..."*; triggers ICE restart + new SDP offer via Socket.IO. If direct fails, forces `coturn` `relay`. | Relays new SDP offer/answer with SFU; records `MEDIA_DISCONNECTED` & `MEDIA_RECONNECTED` (with updated `DIRECT`/`RELAY` candidate type). |
| **3. Both Socket & Media drop** | Reconnects Socket.IO **first**, rejoins room `call_uuid`, **then** renegotiates WebRTC media with SFU. | Holds call session open during a **45-second grace period** (*masa tenggang*, max 3 retries) before failing the call. |
| **4. Grace period exceeded** | Ends call screen with a clear connection-lost notice + 1-tap Redial / Ticket status link. | Stops any active SFU recording (`RECORDING_STOPPED`), marks call `FAILED` (`ended_by = 'SYSTEM'`), and releases the Agent. |

#### D. Audio Controls & Live In-Call Action Cards
- **Controls:** Mute/Unmute, Speaker/Earpiece toggle, Elapsed Call Timer (`02:14`), End Call (`POST /api/calls/{uuid}/hang-up`), plus iOS CallKit / Android ConnectionService foreground audio service so locking the screen or switching apps does not kill WebRTC audio.
- **Live In-Call Action Cards (Socket.IO Room Push):**
  - On `CARD_BLOCKED`: Pushes *"Kartu Debit •••• 1234 telah diblokir (Ref: BLK-20261207-0001)"*.
  - On `TICKET` created: Pushes *"Tiket Tindak Lanjut #TKT-20261207-0042 telah dibuat"*.

### 4.5 Post-Call Summary, Quota Receipt & CSAT (`CALL_FEEDBACK`, `CALL_QUALITY`)
Immediately when `status = 'ENDED'`:
1. **Digital Call Receipt:** Displays call duration, **Data Quota Used** (e.g., `2.45 MB` computed from `CALL_QUALITY.bytes_sent + bytes_received`), any card-block reference numbers, and any linked **Mini-Ticket** card.
2. **1-Tap Rating & Feedback (Rule #16):** 1–5 star selector + optional comment (`500` chars) submitted once per `ENDED` call (`CALL_FEEDBACK`).
3. **Client Telemetry Upload:** App silently submits WebRTC `getStats()` summary (`network_type`, `used_relay`, `avg_rtt_ms`, `avg_jitter_ms`, `packet_loss_pct`, `bytes_sent`, `bytes_received`) as `reporter_side = 'CALLER'` to `CALL_QUALITY`.

### 4.6 Customer Call History & Mini-Ticket Tracker
- **Authenticated Mode ("Riwayat Layanan & Tiket Saya"):**
  - **Tab 1 — Tiket Aktif & Selesai:** Lists all follow-up tickets tied to the customer's `CUSTOMER.id` (`cif_number`), including tickets originally created during a `VERIFIED` Guest Call! Clicking a ticket shows the visual phase stepper, public progress notes from BNI staff, SLA target date, and an action box if additional info/confirmation is requested.
  - **Tab 2 — Riwayat Panggilan:** Lists past in-app calls (`CS_QUERY_UTAMA` pattern) with date, reason, duration, and linked tickets/actions.
- **Guest Mode ("Cek Status Tiket" on Pre-Login Help Screen):**
  - Locked-out customers waiting on a `LOGIN_ISSUE` ticket can check progress without logging in by entering `ticket_number` + matching `phone` (protected by rate-limiting / OTP check), viewing masked status & public instructions!

---

## 5. Web App Features (Staff Workspace: Agent, Supervisor, Admin)

The Web App is a unified single-page application (HTTPS required for Browser WebRTC mic access) with role-adapted navigation for **Agent**, **Supervisor**, and **Admin**.

### 5.1 Staff Authentication & Session Security (`STAFF_USER`)
- **Login (`POST /api/auth/login`):** Lowercase email + BCrypt password verification (designed to swap cleanly with internal Bank SSO/OIDC in production). Rejects deactivated accounts (`is_active = 0`) and records `last_login_at`.
- **Automatic Cleanup on Disconnect:** If an Agent's browser tab closes unexpectedly while `AVAILABLE` (and not in an active call), heartbeat timeout transitions them to `OFFLINE` so calls aren't routed to a dead browser.

### 5.2 Agent Workspace & Softphone Console (`AGENT`, `CALL_SESSION`, `CALL_EVENT`)

#### A. Status & Availability Bar (`AGENT` + `AGENT_STATUS_LOG`)
- Supports **5 operational statuses** aligned with the VoIP Architecture PDF (Page 4 & Page 7):
  - `OFFLINE` (default on login / disconnected)
  - `AVAILABLE` (*Online* — eligible for auto-dispatch, ordered by oldest `status_changed_at`)
  - `BUSY` (system-locked from `RINGING` through `ONGOING`, preventing double-call assignment)
  - `WRAP_UP` (*After-Call Work* — 30-second post-call buffer to finish `agent_notes` and create a **Mini-Ticket**, with a **"Ready Now"** button to return to `AVAILABLE` early)
  - `AWAY` (*Break / Aux* — paused from receiving calls)
- Every status transition updates `AGENT.status_changed_at` (and mirrors to Redis in Scale Stage + appends `AGENT_STATUS_LOG` for shift utilization analytics).
- **Web Connection & Recording Status Bar:** Always displays live Socket.IO + WebRTC SFU connection indicators (`Connected · Direct` / `Connected · TURN Relay` / `Reconnecting...`) and a **Recording Active (`REC`) badge** that illuminates only when SFU confirms `RECORDING_STARTED` after customer consent.

#### B. Incoming Call Screen-Pop (`RINGING` — 30s SLA Timer)
- Triggered instantaneously via Socket.IO push + audible browser ring:
  - **Priority Tag:** Red pulsing badge for `BLOCK_CARD` / `FRAUD_REPORT` / `FAILED_TRANSACTION`; Standard badge for `LOGIN_ISSUE` / `GENERAL`.
  - **Caller Identity Badge:** `AUTHENTICATED` (*Terautentikasi Wondr — CIF & Nama Terverifikasi*) vs `GUEST` (*Tamu — Belum Diverifikasi*).
  - **Wait Time in Queue:** Live counter since `queued_at`.
- **Actions & No-Answer Protection (PDF Page 7 Adjustment):**
  - **Answer (`POST /api/calls/{uuid}/answer`):** Issues Agent's scoped `callToken` + TURN credentials, negotiates WebRTC audio with SFU, transitions `RINGING` → `ONGOING`, logs `ANSWERED`.
  - **Reject (`POST /api/calls/{uuid}/reject`):** Logs `REJECTED`, returns call to **its original queue position** (`queued_at` preserved), and routes to the next available agent. The rejecting agent is skipped for that call for `CALL_REJECT_COOLDOWN_SEC` (default 30 s), so a lone agent is not re-rung with the call they just declined.
  - **30s Ring Timeout (Adjusted Rule #11 & #15):** If an agent fails to answer within `30s`, scheduler logs `RING_TIMEOUT`, returns the call to its **original queue position (`QUEUED` with original `queued_at`)**, and automatically transitions the unresponsive agent to **`AWAY` (unavailable)** rather than `AVAILABLE`—preventing unattended browsers from trapping queued callers!

#### C. Customer 360 & Core Banking Zero-Knowledge Verification
- **For `AUTHENTICATED` Calls (`verification_status = 'LOGGED_IN'`):**
  - Displays green **Verified via Wondr Login** banner with `full_name`, `cif_number`, `phone`, previous `CALL_SESSION` history, and open `TICKET`s immediately.
- **For `GUEST` Calls (`verification_status = 'UNVERIFIED'`):**
  - Displays unverified `guest_name` and `guest_phone` (*"Tamu"* when no name was given) with an amber warning banner: *"Identitas Tamu Belum Terverifikasi — Dilarang memberikan informasi rekening atau melakukan blokir sebelum verifikasi cocok."*
  - **Verification Form (`POST /api/calls/{uuid}/verify`):** Agent inputs caller's spoken `phone`, `birthDate`, and `motherMaidenName`.
  - Backend calls Core Banking `POST /mb/customers/verify` outside the DB transaction:
    - **Match (`true`):** Upserts `CUSTOMER` by `cif_number`, sets `verification_status = 'VERIFIED'`, `verified_by = agentId`, `verified_at = now`, logs `VERIFIED`, and loads the customer's prior calls & tickets. Follow-up tickets open now; card and fraud actions still need the transaction check below.
    - **Mismatch (`false`):** Logs `VERIFICATION_FAILED` and updates attempt counter (`1/3`, `2/3`). On the **3rd failure** (Rule #6), locks `verification_status = 'FAILED'`, disables further verification/account actions, and flags the session for Supervisor review.

  - **Transaction Check (`POST /api/calls/{uuid}/transaction-check`, then `/transaction-check/decision`):** needed before a `VERIFIED` guest's cards or a fraud report, whatever the call reason. The agent enters the account number or a card's last 4 digits, sees the customer's recent transactions, asks an open question without reading the list out, and confirms or rejects the caller. A wrong number or a rejection counts toward the same 3 attempts. CS stores only when the list was viewed and confirmed.

#### D. Core Banking Protective Actions Panel
Unlocked **only** when `verification_status = 'LOGGED_IN'`, or `'VERIFIED'` **and** the transaction check passed (Rule #7; otherwise `409 TRANSACTION_CHECK_REQUIRED`):
1. **Debit Card Lookup & Instant Block (`GET /api/calls/{uuid}/cards`, `POST /api/calls/{uuid}/cards/{cardId}/block`):**
   - Displays cards across all customer accounts from Core Banking: `card_type`, `masked_number` (`5264 **** **** 1234`), `masked_account_number` (`******5678`), and current `status` (`ACTIVE` / `BLOCKED`).
   - Agent clicks **"Blokir Kartu"**, selects reason (`LOST`, `STOLEN`, `FRAUD`, `OTHER`), and confirms verbal customer consent.
   - Core Banking verifies CIF ownership via `CARD → ACCOUNT → CUSTOMER` (Rule #8), blocks the card with `blocked_channel = 'CS_CALL'`, `blocked_by_ref = employee_code`, `source_ref = call_uuid`, and returns `block_ref` (`BLK-...`).
   - CS records `CARD_BLOCKED` in `CALL_EVENT.detail` (`last4=1234;reason=LOST;core_ref=BLK-...`) and pushes the `block_ref` confirmation to both Agent and Customer screens.
2. **Fraud Report Logging (`POST /api/calls/{uuid}/fraud-report`):**
   - Captures structured incident summary, logs `FRAUD_REPORTED` in `CALL_EVENT`, and offers a 1-click **"Escalate to Fraud Investigation Ticket"**.
3. **Guest Protective Scope Guardrail (Rule #9):**
   - When `caller_type = 'GUEST'` (even after `VERIFIED`), UI and Backend strictly allow **protective actions only** (block card, report fraud, create login-reset follow-up ticket). High-risk account mutations (unblocking cards, changing registered phone numbers, executing transfers) remain locked.

#### E. Call Notes, Audit Timeline & Mini-Ticket Creation
- **Live Event Feed:** Chronological `CALL_EVENT` sidebar during the call.
- **Agent Notes (`PUT /api/calls/{uuid}/notes`):** Auto-saving/editable summary (`1000` chars).
- **Create Follow-Up Ticket Drawer:** Available once the caller is `LOGGED_IN` or `VERIFIED` (an answered guest must pass verification first, so an in-call ticket never has a NULL `customer_id`; otherwise `409 CALLER_NOT_VERIFIED`). Pre-fills `call_id`, `customer_id`, `category` (mapped from `call_reason`), and initial description so the agent can issue a ticket number in `< 15 seconds` before hanging up!

---

### 5.3 Supervisor Dashboard & Operations Center

Per `Arsitektur Sistem In-App VoIP Call Center.pdf` (Pages 3, 5, 9), the Supervisor experience separates **zero-overhead, one-way live monitoring (SSE)** from **authenticated REST case/QA actions**:

1. **Read-Only Live Floor Wallboard (`GET /api/dashboard/stream` via One-Way SSE):**
   - **Why SSE (PDF Page 5):** Wallboard monitors and supervisor browsers only consume live state; SSE streams events unidirectionally from the backend/Kafka consumer without bidirectional Socket.IO overhead.
   - **Queue & Abandonment Metrics:** Live `QUEUED` depth (split by Emergency vs Standard), Average Wait Time, Longest Waiting Call (flashes red if Emergency `> 30s`), Active `ONGOING` calls, Abandoned/Missed (`MISSED` + `CANCELLED`) rate, `FAILED` drops, and Today's Average Handle Time (`AVG(duration_sec)`).
   - **Live Agent Roster:** Real-time counts and status grid across `AVAILABLE`, `BUSY`, `WRAP_UP`, `AWAY`, and `OFFLINE` (with time in state since `status_changed_at`).
   - **Real-Time Security & Fraud Alerts:** Instant SSE alert toast whenever a call hits `verification_status = 'FAILED'` (3 failed Core Banking attempts — Kafka notification consumer on PDF Page 9) or `FRAUD_REPORTED`.
2. **Missed & Dropped Call Recovery Queue (REST Action View):**
   - Actionable list of today's `MISSED` (queue timeout) and `FAILED` (exceeded 45s reconnect grace period) sessions with `CUSTOMER.phone` or `guest_phone`, allowing staff to log callback outreach or convert into a Mini-Ticket.
3. **Quality Assurance (QA), Consent-Verified Recordings & VoIP Telemetry (REST Action View):**
   - **Synchronized Call Player (`CALL_RECORDING` + `RECORDING_CONSENT` + `CALL_EVENT`):** Streams encrypted SFU audio from Object Storage via short-lived signed URLs (**every playback/access is role-checked and written to an audit log**, PDF Page 10). Displays linked `RECORDING_CONSENT` proof (`text_version`, `text_hash`, `server_ts`) alongside timeline markers (`ANSWERED`, `VERIFIED`, `CARD_BLOCKED`, `ENDED`).
   - **CSAT Recovery Inbox (`CALL_FEEDBACK`):** Filters low-rated calls (`1★`–`2★`) for service recovery.
   - **Network & Relay Diagnostics (`CALL_QUALITY`):** Compares `CALLER` vs `AGENT` `packet_loss_pct`, `avg_rtt_ms`, `avg_jitter_ms`, and `DIRECT` vs `RELAY` (`coturn`) candidate distribution.
4. **Ticket Escalation & SLA Board (REST Action View):**
   - Triage view of all Mini-Tickets, highlighting tickets nearing/breaching `sla_due_at`, unassigned cases, and `FRAUD_INVESTIGATION` escalations, plus `assigned_to` reassignment and force-offline reset for stuck agents.

---

### 5.4 Admin Portal

1. **Staff & Agent Lifecycle Management (`STAFF_USER` + `AGENT`):**
   - Create staff accounts (`AGENT`, `SUPERVISOR`, `ADMIN`); automatically generate a unique `employee_code` (`AGT-000001`) exclusively for `AGENT`s (Rule #10).
   - Update names/emails, reset passwords, and **Soft-Deactivate** accounts (`is_active = 0`, preserving historical `CALL_SESSION` and `CALL_EVENT` foreign keys per `db-spec.md` §4).
2. **Analytical Reports & Database Health (`db/05-laporan.sql` Views):**
   - **Customer & Status Summary (`CS_LAP_RINGKASAN`):** Call volume and average handle duration grouped by customer/status, exportable to CSV.
   - **Compliance & Invariant Monitor (`CS_CEK_VALIDASI`):** Live health indicator verifying `0` business rule anomalies (e.g., no card blocked prior to verification, no invalid call timestamps).
   - **Core Banking Unpaired Accounts Check (`CS_LAP_TANPA_PASANGAN`)** & **Global Audit Log Explorer (`CALL_EVENT` + `TICKET_EVENT`)**.
3. **Operational Configuration:**
   - View/manage tunable runtime thresholds (Ring timeout `30s`, Max queue wait before `MISSED`, Guest session rate-limits, TURN/Core Banking `/health` status).

---

## 6. Mini-Ticket System Specification (New Feature Extension)

### 6.1 Why We Need It
While `db-spec.md` handles synchronous call actions (`verify`, `blockCard`, `reportFraud`), many banking issues reported on a call require **asynchronous back-office work** taking hours or business days:
- **Login / Account Recovery (`LOGIN_ISSUE`):** Device binding reset review, locked profile investigation when self-service OTP fails.
- **Fraud & Dispute Investigation (`FRAUD_INVESTIGATION`):** Chronology verification, interbank trace, chargeback review after an initial `FRAUD_REPORTED` call.
- **Card Replacement Follow-Up (`CARD_REPLACEMENT`):** Issuing/shipping a replacement card after `CARD_BLOCKED`.
- **Transaction Discrepancy (`TRANSACTION_DISPUTE`):** Failed BI-FAST / QRIS / bill payment debit where funds haven't auto-reversed yet.

Without a Mini-Ticket system, customers repeatedly call back ("repeat callers") just to ask *"Bagaimana kelanjutan laporan saya kemarin?"*, inflating queue wait times!

---

### 6.2 Ticket Lifecycle Phases: 3-Phase Baseline vs Recommended 5-Phase Model

You proposed a clean 3-phase flow (`CREATED`, `IN_PROGRESS`, `COMPLETED`) and invited recommendations for additional phases if beneficial. Below is a comparison and our **hybrid recommendation**:

| Aspect | Option A: 3-Phase Baseline | Option B: Recommended 5-Phase Model (Best Practice) |
| --- | --- | --- |
| **Statuses** | `CREATED` → `IN_PROGRESS` → `COMPLETED` | `CREATED` → `IN_PROGRESS` ⇄ `WAITING_CUSTOMER` → `COMPLETED` (+ `CANCELLED`) |
| **Pros** | Ultra-minimal; zero training needed. | Handles real banking blockers (missing customer screenshot/info) & invalid/duplicate tickets cleanly without breaking SLA metrics. |
| **Cons** | 1. If staff needs a screenshot/confirmation from the customer, ticket stays stuck in `IN_PROGRESS` and unfairly breaches SLA.<br/>2. Duplicate or withdrawn tickets must be falsely marked `COMPLETED` (skewing resolution stats). | Slightly more states on the Staff Web App (5 instead of 3). |

> [!TIP]
> **Recommended Design (Best of Both Worlds):**
> Store **5 statuses in the Database (`CS_APP.TICKET`)** for operational accuracy, while rendering a **clean 3-Stage Progress Stepper on the wondr Mobile App**:
> 1. **Dibuat (`CREATED`)** — *Laporan diterima & nomor tiket diterbitkan.*
> 2. **Diproses (`IN_PROGRESS` / `WAITING_CUSTOMER`)** — *Tim BNI sedang menangani laporan Anda* (displays an interactive **"Butuh Konfirmasi Anda"** badge if `WAITING_CUSTOMER`!).
> 3. **Selesai (`COMPLETED` / `CANCELLED`)** — *Penanganan selesai disertai ringkasan solusi resmi.*

#### Ticket State Machine (`Option B`)

```mermaid
stateDiagram-v2
  [*] --> CREATED : Agent creates ticket (during/after Call)
  CREATED --> IN_PROGRESS : Agent / Supervisor picks up or assigns
  CREATED --> CANCELLED : Duplicate / Created in error
  IN_PROGRESS --> WAITING_CUSTOMER : Staff requests extra info / confirmation (SLA paused)
  WAITING_CUSTOMER --> IN_PROGRESS : Customer replies in wondr or calls back (SLA resumes)
  IN_PROGRESS --> COMPLETED : Issue resolved + resolution_notes added
  WAITING_CUSTOMER --> CANCELLED : Customer withdraws / No response past expiry
  COMPLETED --> [*]
  CANCELLED --> [*]
```

| Status | Meaning | SLA Timer | Customer Mobile Display |
| --- | --- | --- | --- |
| `CREATED` | Logged from a call (or missed-call callback); waiting for handler pickup. | Running | Step 1: **Tiket Dibuat** |
| `IN_PROGRESS` | Assigned staff/specialist is actively working on the case. | Running | Step 2: **Sedang Diproses** |
| `WAITING_CUSTOMER` | Bank needs additional detail/confirmation from customer in wondr. | Paused | Step 2: **Menunggu Konfirmasi Anda** *(Action badge)* |
| `COMPLETED` | Case resolved; `resolution_notes` published to customer. | Stopped | Step 3: **Selesai** *(Shows solution summary)* |
| `CANCELLED` | Closed as duplicate, withdrawn by customer, or unverified expiry. | Stopped | **Dibatalkan** *(Shows reason)* |

---

### 6.3 Proposed Database Schema Extension (`V3__voip_consent_and_mini_ticket.sql`)

Designed in 100% compliance with `db-spec.md` §4 conventions AND reconciled with the 10-entity model on Page 4 of `Arsitektur Sistem In-App VoIP Call Center.pdf` (`ConsentText`, `RecordingConsent`, SFU-generated `Recording`, `Agent` `WRAP_UP` + `AgentStatusLog`, and `Ticket` + `TicketEvent`):

#### Updated `CS_APP` ERD (VoIP Consent + Mini-Ticket Extension)

```mermaid
erDiagram
  STAFF_USER ||--o| AGENT : "agent profile"
  AGENT ||--o{ AGENT_STATUS_LOG : "riwayat status"
  CUSTOMER |o--o{ CALL_SESSION : "menelepon"
  AGENT |o--o{ CALL_SESSION : "menangani"
  CALL_SESSION ||--o{ CALL_EVENT : "audit & voip event"
  CALL_SESSION ||--o| CALL_FEEDBACK : "rating"
  CALL_SESSION ||--o{ CALL_QUALITY : "kualitas & kuota"
  CONSENT_TEXT ||--o{ RECORDING_CONSENT : "versi teks"
  CALL_SESSION ||--o| RECORDING_CONSENT : "persetujuan rekam"
  RECORDING_CONSENT ||--o| CALL_RECORDING : "wajib GIVEN"
  CALL_SESSION ||--o| CALL_RECORDING : "rekaman SFU"
  CALL_SESSION |o--o{ TICKET : "tindak lanjut"
  CUSTOMER |o--o{ TICKET : "milik nasabah"
  STAFF_USER ||--o{ TICKET : "membuat / menangani"
  TICKET ||--o{ TICKET_EVENT : "progres & catatan"
```

#### Data Dictionary: `TICKET` & `TICKET_EVENT`

**1. `TICKET`: Satu kasus tindak lanjut (1 panggilan bisa melahirkan 0..N tiket, umumnya 0..1)**

| Column | Oracle Type | Required | Description |
| --- | --- | --- | --- |
| `id` | `NUMBER(19)` | Yes | PK (Identity) |
| `ticket_number` | `VARCHAR2(30)` | Yes | Public reference shown to customer, unique (e.g., `TKT-20261207-0001`) |
| `call_id` | `NUMBER(19)` | Conditional | FK to `CALL_SESSION.id`. Links ticket to originating voice call. |
| `customer_id` | `NUMBER(19)` | Conditional | FK to `CUSTOMER.id`. Populated for all `AUTHENTICATED` and `VERIFIED` guest calls. |
| `contact_phone` | `VARCHAR2(20)` | No | Snapshot of callback/lookup phone (`CUSTOMER.phone`, else the number the Agent entered, else `guest_phone`). |
| `category` | `VARCHAR2(30)` | Yes | `LOGIN_ISSUE`, `CARD_REPLACEMENT`, `FRAUD_INVESTIGATION`, `TRANSACTION_DISPUTE`, `GENERAL` |
| `priority` | `VARCHAR2(15)` | Yes | `LOW`, `MEDIUM`, `HIGH`, `URGENT` (Default `HIGH` for Fraud/Card, `MEDIUM` otherwise) |
| `subject` | `VARCHAR2(150)` | Yes | Short customer-friendly title (shown in wondr app tracker) |
| `description` | `VARCHAR2(1000)` | Yes | Problem details captured by the Agent |
| `status` | `VARCHAR2(25)` | Yes | `CREATED`, `IN_PROGRESS`, `WAITING_CUSTOMER`, `COMPLETED`, `CANCELLED` |
| `created_by` | `NUMBER(19)` | Yes | FK to `STAFF_USER.id` (Agent/Supervisor who created the ticket) |
| `assigned_to` | `NUMBER(19)` | No | FK to `STAFF_USER.id` (Staff currently working on the ticket) |
| `resolution_notes` | `VARCHAR2(1000)` | Conditional | Required when `status = 'COMPLETED'`. Customer-visible final resolution message. |
| `sla_due_at` | `TIMESTAMP` | Yes | Target completion timestamp in UTC based on `priority` / `category` |
| `resolved_at` | `TIMESTAMP` | Conditional | Populated when `status` reaches `COMPLETED` or `CANCELLED` |
| `created_at` | `TIMESTAMP` | Yes | UTC creation timestamp |
| `updated_at` | `TIMESTAMP` | Yes | UTC last update timestamp |

**2. `TICKET_EVENT`: Riwayat perubahan status, progres publik nasabah, & catatan internal staf**

| Column | Oracle Type | Required | Description |
| --- | --- | --- | --- |
| `id` | `NUMBER(19)` | Yes | PK (Identity) |
| `ticket_id` | `NUMBER(19)` | Yes | FK to `TICKET.id` |
| `event_type` | `VARCHAR2(30)` | Yes | `CREATED`, `ASSIGNED`, `STATUS_CHANGED`, `PUBLIC_UPDATE`, `INTERNAL_NOTE`, `CUSTOMER_REPLY` |
| `from_status` | `VARCHAR2(25)` | No | Previous status (for `STATUS_CHANGED`) |
| `to_status` | `VARCHAR2(25)` | No | New status (for `CREATED` / `STATUS_CHANGED`) |
| `actor_type` | `VARCHAR2(20)` | Yes | `AGENT`, `SUPERVISOR`, `ADMIN`, `CALLER`, `SYSTEM` |
| `actor_id` | `NUMBER(19)` | Conditional | FK to `STAFF_USER.id` (Required for staff actors; `NULL` for `CALLER`/`SYSTEM`) |
| `is_public` | `NUMBER(1)` | Yes | `1` = Visible on Customer's wondr Mobile Timeline; `0` = Internal Staff-only note |
| `message` | `VARCHAR2(1000)` | No | Progress update message, customer reply, or internal investigation note |
| `created_at` | `TIMESTAMP` | Yes | UTC event timestamp |

#### Reference Oracle DDL (`db/08-v2-v3-extensions.sql` — Run After `db/00-run-all.sql`)

> [!NOTE]
> Constraint names below match [`db/01-ddl.sql`](../db/01-ddl.sql) (`ck_staff_user_role`, `ck_agent_availability`, `ck_call_event_event_type`, `ck_call_event_actor_type`, `ck_call_event_actor_id`), and Phase 2 tables (`CALL_FEEDBACK`, `CALL_QUALITY`, `CALL_RECORDING`) are created cleanly alongside `CONSENT_TEXT`, `RECORDING_CONSENT`, `TICKET`, and `TICKET_EVENT` so `db/01-ddl.sql` stays untouched for ALP lab grading scripts.

```sql
-- 1. Role, Agent WRAP_UP, Candidate Type & VoIP Event Extensions (matching db/01-ddl.sql names)
ALTER TABLE staff_user DROP CONSTRAINT ck_staff_user_role;
ALTER TABLE staff_user ADD CONSTRAINT ck_staff_user_role
  CHECK (role IN ('AGENT', 'SUPERVISOR', 'ADMIN'));

ALTER TABLE agent DROP CONSTRAINT ck_agent_availability;
ALTER TABLE agent ADD CONSTRAINT ck_agent_availability
  CHECK (availability IN ('OFFLINE', 'AVAILABLE', 'BUSY', 'WRAP_UP', 'AWAY'));

CREATE TABLE agent_status_log (
  id          NUMBER(19) GENERATED BY DEFAULT AS IDENTITY,
  agent_id    NUMBER(19)   NOT NULL,
  status      VARCHAR2(20) NOT NULL,
  changed_at  TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
  CONSTRAINT pk_agent_status_log PRIMARY KEY (id),
  CONSTRAINT fk_asl_agent        FOREIGN KEY (agent_id) REFERENCES agent(user_id),
  CONSTRAINT ck_asl_status       CHECK (status IN ('OFFLINE', 'AVAILABLE', 'BUSY', 'WRAP_UP', 'AWAY'))
);
CREATE INDEX ix_asl_agent_time ON agent_status_log (agent_id, changed_at DESC);

ALTER TABLE call_session ADD (candidate_type VARCHAR2(10));
ALTER TABLE call_session ADD CONSTRAINT ck_call_candidate
  CHECK (candidate_type IN ('DIRECT', 'RELAY'));

ALTER TABLE call_event DROP CONSTRAINT ck_call_event_event_type;
ALTER TABLE call_event ADD CONSTRAINT ck_call_event_event_type CHECK (event_type IN (
  'CREATED', 'RINGING', 'REJECTED', 'RING_TIMEOUT', 'ANSWERED', 'RECONNECTED',
  'ENDED', 'CANCELLED', 'MISSED', 'FAILED',
  'VERIFIED', 'VERIFICATION_FAILED', 'CARD_BLOCKED', 'FRAUD_REPORTED',
  'MEDIA_CONNECTED', 'MEDIA_DISCONNECTED', 'MEDIA_RECONNECTED',
  'SIGNALING_DISCONNECTED', 'SIGNALING_RECONNECTED',
  'RECORDING_CONSENT_GIVEN', 'RECORDING_CONSENT_DECLINED',
  'RECORDING_STARTED', 'RECORDING_STOPPED', 'TICKET_CREATED'
));

ALTER TABLE call_event DROP CONSTRAINT ck_call_event_actor_type;
ALTER TABLE call_event ADD CONSTRAINT ck_call_event_actor_type
  CHECK (actor_type IN ('SYSTEM', 'CALLER', 'AGENT', 'SUPERVISOR', 'ADMIN'));

ALTER TABLE call_event DROP CONSTRAINT ck_call_event_actor_id;
ALTER TABLE call_event ADD CONSTRAINT ck_call_event_actor_id CHECK (
  (actor_type IN ('AGENT', 'SUPERVISOR', 'ADMIN') AND actor_id IS NOT NULL)
  OR (actor_type IN ('SYSTEM', 'CALLER') AND actor_id IS NULL)
);

-- 2. Consent Text, Recording Consent & Phase 2 Tables (Feedback, Quality, SFU Recording)
CREATE TABLE consent_text (
  version         VARCHAR2(20)   NOT NULL,
  text_body       VARCHAR2(2000) NOT NULL,
  text_hash       CHAR(64)       NOT NULL, -- SHA-256 hex
  effective_from  TIMESTAMP      NOT NULL,
  created_at      TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
  CONSTRAINT pk_consent_text PRIMARY KEY (version)
);

CREATE TABLE recording_consent (
  id                   NUMBER(19) GENERATED BY DEFAULT AS IDENTITY,
  call_id              NUMBER(19)    NOT NULL,
  text_version         VARCHAR2(20)  NOT NULL,
  text_hash            CHAR(64)      NOT NULL,
  decision             VARCHAR2(15)  NOT NULL,
  verification_status  VARCHAR2(20)  NOT NULL,
  device_info          VARCHAR2(200),
  client_ip            VARCHAR2(45),
  nonce                VARCHAR2(64)  NOT NULL,
  created_at           TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
  CONSTRAINT pk_recording_consent PRIMARY KEY (id),
  CONSTRAINT uq_rconsent_call     UNIQUE (call_id),
  CONSTRAINT uq_rconsent_nonce    UNIQUE (nonce),
  CONSTRAINT fk_rconsent_call     FOREIGN KEY (call_id)      REFERENCES call_session(id),
  CONSTRAINT fk_rconsent_version  FOREIGN KEY (text_version) REFERENCES consent_text(version),
  CONSTRAINT ck_rconsent_decision CHECK (decision IN ('GIVEN', 'DECLINED'))
);

CREATE TABLE call_feedback (
  call_id        NUMBER(19) NOT NULL,
  rating         NUMBER(1)  NOT NULL,
  feedback_text  VARCHAR2(500),
  created_at     TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
  CONSTRAINT pk_call_feedback PRIMARY KEY (call_id),
  CONSTRAINT fk_fb_call       FOREIGN KEY (call_id) REFERENCES call_session(id),
  CONSTRAINT ck_fb_rating     CHECK (rating BETWEEN 1 AND 5)
);

CREATE TABLE call_quality (
  id               NUMBER(19) GENERATED BY DEFAULT AS IDENTITY,
  call_id          NUMBER(19)   NOT NULL,
  reporter_side    VARCHAR2(20) NOT NULL,
  network_type     VARCHAR2(20) DEFAULT 'UNKNOWN' NOT NULL,
  used_relay       NUMBER(1)    NOT NULL,
  avg_rtt_ms       NUMBER(6),
  avg_jitter_ms    NUMBER(7,1),
  packet_loss_pct  NUMBER(5,2),
  bytes_sent       NUMBER(15),
  bytes_received   NUMBER(15),
  created_at       TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
  CONSTRAINT pk_call_quality PRIMARY KEY (id),
  CONSTRAINT fk_cq_call      FOREIGN KEY (call_id) REFERENCES call_session(id),
  CONSTRAINT uq_cq_call_side UNIQUE (call_id, reporter_side),
  CONSTRAINT ck_cq_side      CHECK (reporter_side IN ('CALLER', 'AGENT')),
  CONSTRAINT ck_cq_network   CHECK (network_type IN ('WIFI', 'CELLULAR', 'ETHERNET', 'UNKNOWN')),
  CONSTRAINT ck_cq_relay     CHECK (used_relay IN (0, 1)),
  CONSTRAINT ck_cq_loss      CHECK (packet_loss_pct BETWEEN 0 AND 100)
);

CREATE TABLE call_recording (
  call_id       NUMBER(19)    NOT NULL,
  consent_id    NUMBER(19)    NOT NULL,
  storage_path  VARCHAR2(500) NOT NULL,
  checksum      CHAR(64)      NOT NULL, -- SHA-256 hex of encrypted audio object
  mime_type     VARCHAR2(50)  NOT NULL,
  size_bytes    NUMBER(15)    NOT NULL,
  duration_sec  NUMBER(10)    NOT NULL,
  started_at    TIMESTAMP     NOT NULL,
  stopped_at    TIMESTAMP     NOT NULL,
  uploaded_by   NUMBER(19),             -- NULL when uploaded by SFU Media Server
  created_at    TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
  CONSTRAINT pk_call_recording PRIMARY KEY (call_id),
  CONSTRAINT uq_rec_consent    UNIQUE (consent_id),
  CONSTRAINT fk_rec_call       FOREIGN KEY (call_id)     REFERENCES call_session(id),
  CONSTRAINT fk_rec_consent    FOREIGN KEY (consent_id)  REFERENCES recording_consent(id),
  CONSTRAINT fk_rec_agent      FOREIGN KEY (uploaded_by) REFERENCES agent(user_id)
);

-- 3. ===================== TICKET =====================
CREATE TABLE ticket (
  id                NUMBER(19) GENERATED BY DEFAULT AS IDENTITY,
  ticket_number     VARCHAR2(30)   NOT NULL,
  call_id           NUMBER(19),
  customer_id       NUMBER(19),
  contact_phone     VARCHAR2(20),
  category          VARCHAR2(30)   NOT NULL,
  priority          VARCHAR2(15)   DEFAULT 'MEDIUM' NOT NULL,
  subject           VARCHAR2(150)  NOT NULL,
  description       VARCHAR2(1000) NOT NULL,
  status            VARCHAR2(25)   DEFAULT 'CREATED' NOT NULL,
  created_by        NUMBER(19)     NOT NULL,
  assigned_to       NUMBER(19),
  resolution_notes  VARCHAR2(1000),
  sla_due_at        TIMESTAMP      NOT NULL,
  resolved_at       TIMESTAMP,
  created_at        TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
  updated_at        TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
  CONSTRAINT pk_ticket             PRIMARY KEY (id),
  CONSTRAINT uq_ticket_number      UNIQUE (ticket_number),
  CONSTRAINT fk_ticket_call        FOREIGN KEY (call_id)     REFERENCES call_session(id),
  CONSTRAINT fk_ticket_customer    FOREIGN KEY (customer_id) REFERENCES customer(id),
  CONSTRAINT fk_ticket_created_by  FOREIGN KEY (created_by)  REFERENCES staff_user(id),
  CONSTRAINT fk_ticket_assigned_to FOREIGN KEY (assigned_to) REFERENCES staff_user(id),
  CONSTRAINT ck_ticket_origin      CHECK (customer_id IS NOT NULL OR call_id IS NOT NULL),
  CONSTRAINT ck_ticket_category    CHECK (category IN (
    'LOGIN_ISSUE', 'CARD_REPLACEMENT', 'FRAUD_INVESTIGATION', 'TRANSACTION_DISPUTE', 'GENERAL'
  )),
  CONSTRAINT ck_ticket_priority    CHECK (priority IN ('LOW', 'MEDIUM', 'HIGH', 'URGENT')),
  CONSTRAINT ck_ticket_status      CHECK (status IN (
    'CREATED', 'IN_PROGRESS', 'WAITING_CUSTOMER', 'COMPLETED', 'CANCELLED'
  )),
  CONSTRAINT ck_ticket_completed   CHECK (
    status <> 'COMPLETED' OR (resolution_notes IS NOT NULL AND resolved_at IS NOT NULL)
  ),
  CONSTRAINT ck_ticket_closed_time CHECK (
    status NOT IN ('COMPLETED', 'CANCELLED') OR resolved_at IS NOT NULL
  )
);

CREATE INDEX ix_ticket_customer ON ticket (customer_id, created_at DESC);
CREATE INDEX ix_ticket_status   ON ticket (status, priority, sla_due_at);
CREATE INDEX ix_ticket_assigned ON ticket (assigned_to, status);
CREATE INDEX ix_ticket_call     ON ticket (call_id);

-- ===================== TICKET_EVENT =====================
CREATE TABLE ticket_event (
  id           NUMBER(19) GENERATED BY DEFAULT AS IDENTITY,
  ticket_id    NUMBER(19)    NOT NULL,
  event_type   VARCHAR2(30)  NOT NULL,
  from_status  VARCHAR2(25),
  to_status    VARCHAR2(25),
  actor_type   VARCHAR2(20)  NOT NULL,
  actor_id     NUMBER(19),
  is_public    NUMBER(1)     DEFAULT 1 NOT NULL,
  message      VARCHAR2(1000),
  created_at   TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
  CONSTRAINT pk_ticket_event       PRIMARY KEY (id),
  CONSTRAINT fk_tevent_ticket      FOREIGN KEY (ticket_id) REFERENCES ticket(id),
  CONSTRAINT fk_tevent_actor       FOREIGN KEY (actor_id)  REFERENCES staff_user(id),
  CONSTRAINT ck_tevent_type        CHECK (event_type IN (
    'CREATED', 'ASSIGNED', 'STATUS_CHANGED', 'PUBLIC_UPDATE', 'INTERNAL_NOTE', 'CUSTOMER_REPLY'
  )),
  CONSTRAINT ck_tevent_actor_type  CHECK (actor_type IN (
    'SYSTEM', 'CALLER', 'AGENT', 'SUPERVISOR', 'ADMIN'
  )),
  CONSTRAINT ck_tevent_actor       CHECK (
    (actor_type IN ('AGENT', 'SUPERVISOR', 'ADMIN') AND actor_id IS NOT NULL)
    OR (actor_type IN ('SYSTEM', 'CALLER') AND actor_id IS NULL)
  ),
  CONSTRAINT ck_tevent_public      CHECK (is_public IN (0, 1)),
  CONSTRAINT ck_tevent_internal    CHECK (event_type <> 'INTERNAL_NOTE' OR is_public = 0)
);

CREATE INDEX ix_tevent_ticket ON ticket_event (ticket_id, is_public, created_at);
```

### 6.4 End-to-End Call-to-Ticket Sequence

```mermaid
sequenceDiagram
  participant C as Customer (wondr App)
  participant B as Backend CS
  participant A as Agent (Web Workspace)
  participant S as Supervisor / Back-Office

  C->>B: Start Call (AUTHENTICATED or VERIFIED GUEST)
  B->>A: Dispatch & Connect VoIP Call (ONGOING)
  Note over C,A: Issue requires back-office investigation (e.g. Failed Transfer / Fraud / Login Reset)
  A->>B: POST /api/tickets (callUuid, category, priority, subject, description)
  B-->>A: Ticket Created (TKT-20261207-0042, status = CREATED)
  B-->>C: WS Event: ticket_created (Live Card shown in-call)
  A->>B: POST /api/calls/{uuid}/end
  C->>B: GET /api/me/tickets/TKT-20261207-0042 (Sees Step 1: CREATED)
  S->>B: PATCH /api/tickets/TKT-20261207-0042/status (IN_PROGRESS + public message)
  B-->>C: Push Notification: "Tiket #TKT-20261207-0042 sedang diproses"
  opt Extra customer confirmation needed
    S->>B: PATCH /api/tickets/TKT-20261207-0042/status (WAITING_CUSTOMER)
    C->>B: POST /api/me/tickets/TKT-20261207-0042/reply (Customer sends details -> auto IN_PROGRESS)
  end
  S->>B: PATCH /api/tickets/TKT-20261207-0042/status (COMPLETED + resolutionNotes)
  B-->>C: Push Notification: "Laporan #TKT-20261207-0042 telah selesai!"
```

---

## 7. Additional Recommended Features ("Completing the Product")

To elevate **wondr Care** from a basic school project into a flagship digital-banking experience, the following high-impact features complement the core `db-spec.md` foundation:

### 7.1 Smart Queue Callback ("Jangan Tunggu di Antrean")
- **Problem:** Peak banking hours (payday, system maintenance) create queue spikes where customers don't want to hold their phone open for 10 minutes.
- **Feature:** When `queue_position > 5` or wait time exceeds 3 minutes (or call becomes `MISSED` / `FAILED`), the mobile app displays **"Minta Dihubungi Kembali"**. It creates a `CREATED` callback ticket/entry using `CUSTOMER.phone` or `guest_phone`, preserving their place so an Agent/Supervisor can follow up cleanly.

### 7.2 Contextual Transaction Deep-Linking
- **Problem:** Customers calling about a failed transfer spend the first 2 minutes spelling out timestamps, nominal amounts, and reference IDs.
- **Feature:** Tapping **"Hubungi CS"** from a specific transaction detail screen in wondr (Authenticated Mode) attaches a non-PII context summary (e.g., `txRef=TRX-99812;type=QRIS;status=PENDING`) into the initial call metadata, popping it right onto the Agent's screen when `RINGING`!

### 7.3 Real-Time In-Call Visual Action Cards & Step-Up Confirmation
- **Problem:** Over voice-only calls, customers may mishear reference numbers (`BLK-20261130-0001` or `TKT-20261207-0042`) or feel unsure which card ending in `1234` is about to be blocked.
- **Feature:** Using the existing Socket.IO room (`call_uuid`), push interactive visual cards to the customer's mobile call screen:
  - **Pre-Block Confirmation Card:** *"Agen akan memblokir Kartu Debit 5264 •••• 1234 — Ketuk Konfirmasi"* (optional extra safety alongside verbal confirmation).
  - **Live Completion Receipt Card:** Instant copyable `block_ref` and `ticket_number` cards.

### 7.4 Agent After-Call Work (`WRAP_UP`) Buffer
- **Problem:** Under strict Rule #15, setting an agent immediately from `BUSY` to `AVAILABLE` the millisecond `endCall` runs causes the next queued call to ring immediately—before the agent finishes typing `agent_notes` or creating the customer's Mini-Ticket!
- **Feature:** Introduce a configurable `30s` **Wrap-Up Window** post-call (either via an `ACW` timer or `WRAP_UP` availability state) with a **"Selesai Catatan & Siap Terima Call"** button so notes and tickets are high-quality without starving the queue.

### 7.5 Automated Push Notifications & Downloadable Service Proof
- **Feature:** Trigger wondr Push Notifications on every public ticket transition (`IN_PROGRESS`, `WAITING_CUSTOMER`, `COMPLETED`), and allow customers to save/share an official **Bukti Pemblokiran Kartu / Penyelesaian Laporan** PDF/image receipt from wondr History.

### 7.6 AI Post-Call Summary & Auto-Drafted Ticket (Phase 3 Future Horizon)
- **Feature:** Once `CALL_RECORDING` (`V2__phase2.sql`) is active, run speech-to-text + internal LLM summarization to auto-suggest `agent_notes` and pre-fill the `TICKET` `subject`/`description` for Agent 1-click approval during Wrap-Up.

---

## 8. Complete API Surface Summary

Aligning existing backend routes (`src/routes/*.ts`), `db-spec.md` §9, and new endpoints needed for Production Auth, Dashboards, Realtime VoIP, Phase 2, and Mini-Tickets:

| Domain | Endpoint | Actor | Status in Repo | Purpose |
| --- | --- | --- | --- | --- |
| **Wondr Core** | `POST /wondr/auth/login`, `/refresh`, `/logout`, `GET /wondr/.well-known/jwks.json` | Mobile App / Backend CS | ✅ Built (`core-sim`) | Customer Wondr login, token rotation, JWKS verification |
| **Core Banking** | `POST /mb/customers/verify`, `GET /mb/customers/:cif/cards`, `POST /mb/customers/:cif/transactions/lookup`, `POST /mb/cards/:id/block` | Backend CS only | ✅ Built (Gateway + `core-sim`) | Zero-knowledge verification, card listing, CIF-checked card block |
| **Guest & Staff Auth** | `POST /api/guest/session` | Mobile Guest | ✅ Built | Rate-limited 15m single-call `GUEST` JWT |
| **Guest & Staff Auth** | `POST /api/auth/staff/login`, `GET /api/auth/staff/me` | Web Staff | ✅ Built | Staff JWT login (`AGENT`, `SUPERVISOR`, `ADMIN`) + `last_login_at` |
| **Caller Call Flow** | `POST /api/calls`, `GET /api/calls/:uuid/queue-position`, `POST /api/calls/:uuid/session`, `/cancel`, `/hang-up`, `/callback` | Mobile (Auth & Guest) | ✅ Built | Start call (+ optional `context`), live queue position, rejoin/renew session, cancel, hang up, callback ticket |
| **Agent Call Flow** | `GET /api/calls`, `GET /api/calls/:uuid`, `/events`, `POST .../answer`, `/reject`, `/end`, `PUT .../notes`, `POST .../cancel-queued` | Web Staff | ✅ Built | Call console, state transitions, audit events, wrap-up notes, supervisor queue cancel |
| **Agent CB Actions** | `POST /api/calls/:uuid/verify`, `POST .../transaction-check`, `POST .../transaction-check/decision`, `GET .../cards`, `POST .../cards/:cardId/block`, `POST .../fraud-report` | Web Agent | ✅ Built | Guest verification, debit card block, fraud report |
| **Staff & Agent Mgmt** | `PUT /api/staff/me/availability`, `POST /api/staff/:id/force-offline`, CRUD `/api/staff`, `/api/customers` | Agent / Supervisor / Admin | ✅ Built | Agent availability (`WRAP_UP` + `AGENT_STATUS_LOG`), force-offline, staff & customer directory |
| **VoIP, SFU & Realtime** | `GET /api/turn-credentials`, `WS /ws/signaling` (`consent`, mediasoup, status), `GET /api/dashboard/stream` (SSE), `/snapshot`, `/callbacks`, `sfu/` (`/rooms/**`) | Mobile, Web, SFU | ✅ Built (`coturn` + `sfu` + WS + SSE) | HMAC-SHA1 TURN credentials, Socket.IO room per `call_uuid`, Button-1 consent, 4-case reconnect, read-only supervisor SSE |
| **Mini-Tickets (Staff)** | `POST /api/tickets`, `GET /api/tickets`, `GET /api/tickets/:ticketNo`, `PATCH /api/tickets/:ticketNo`, `POST .../notes` | Agent / Supervisor / Admin (RO) | ✅ Built (`V3`) | Create ticket from call, triage queue, 5-phase transitions + SLA pause, public/internal notes |
| **Mini-Tickets (Cust)** | `GET /api/me/calls`, `GET /api/me/tickets`, `GET /api/me/tickets/:ticketNo`, `POST /api/me/tickets/:ticketNo/reply`, `POST /api/guest/tickets/lookup` | Mobile (Auth & Guest) | ✅ Built (`V3`) | Caller history, 3-step customer ticket tracker, reply when `WAITING_CUSTOMER`, rate-limited guest lookup |
| **Call Recording (QA)** | `GET /api/recordings`, `GET /api/calls/:uuid/recording`, `GET .../recording/access`, `GET .../recording-url` (Audited, `SUPERVISOR`), `GET /api/recordings/:uuid/audio` (playback token, Range), `POST /internal/sfu/recordings/:uuid` + `/failed` (SFU webhooks, internal network only), WS `recording_state` | Supervisor / Admin (RO) / SFU | ✅ Built (`V6`) | Consent-gated SFU recording (Ogg Opus, stereo by default, configurable via `SFU_RECORDING_CHANNELS`), AES-256-GCM encrypted in RustFS (S3), audited playback, retention purge (`RECORDING_RETENTION_DAYS`), REC indicator on both sides |
| **Phase 2 & QA** | `POST /api/calls/:uuid/feedback`, `POST .../quality`, `GET /api/reports/summary` | Mobile / Web | ⬜ Phase 2 (tables ready in `V2`+`V3`) | CSAT rating, WebRTC stats/quota, reports |

---

## 9. Non-Functional, Security & Deployment Requirements

1. **Banking & OJK / UU PDP (UU No. 27/2022) Compliance:**
   - **Zero Recording Without Persisted Consent:** SFU Media Server never starts recording unless `RECORDING_CONSENT` (`decision = 'GIVEN'`, versioned `text_hash`, one-time `nonce`, server timestamp) is committed in Oracle (`CS_APP`). Declining consent allows the voice call to continue unrecorded.
   - **Media Zone Isolation & Audited Playback:** Because the SFU decrypts `DTLS-SRTP` streams to record them, the SFU cluster and encrypted Object Storage sit in a restricted security zone. Every Supervisor `CALL_RECORDING` playback requires RBAC authorization, generates a short-lived signed URL, and writes an immutable access audit log.
   - **Zero-Knowledge PII & Card Masking:** Strict zero-storage of `birth_date`, `mother_maiden_name`, full PAN, CVV, PIN, or OTP in `CS_APP` or logs.
   - **Append-Only Audit Store:** No physical `DELETE` or `UPDATE` on `CALL_EVENT`, `RECORDING_CONSENT`, or `TICKET_EVENT`; all timestamps use server UTC (`SYS_EXTRACT_UTC(SYSTIMESTAMP)`).
2. **Transport, Firewall & Deployment Topology (PDF Pages 10–11 & `coturn/README.md`):**
   - **TLS Everywhere:** HTTPS (`443`) for REST & SSE; WSS (`443` with Load Balancer sticky sessions) for Socket.IO signaling; TURNS (`5349` or multiplexed on `443` via Nginx `ssl_preread`) + STUN/TURN (`3478` UDP/TCP, relay ports `49152–65535/udp`) for `coturn`, plus RTP UDP ports on the SFU Media Server.
   - **Separate Media Processes Since Day 1:** Even in Stage 1 (when Express API + Socket.IO share one Bun/Node process), **`mediasoup`/`Janus` (SFU)** and **`coturn`** run as isolated services so CPU/bandwidth-heavy audio forwarding never starves API/signaling event loops, with multi-instance SFU health checks in production to eliminate single points of failure.
   - **NTP Clock Sync:** Backend and `coturn` servers must stay NTP-synchronized so short-lived HMAC-SHA1 TURN credentials (`TURN_CREDENTIAL_TTL=3600`) validate reliably.
3. **Concurrency & Data Integrity:**
   - Database unique function-based indexes (`ux_call_active_customer`, `ux_call_active_agent`, `ux_call_active_device`) guarantee at most **1 active call** per customer, agent, and device (HTTP `409 Conflict`).
   - Core Banking HTTP calls execute **outside** Oracle DB transactions so external latency never holds DB locks.
4. **Abuse & DoS Protection:**
   - Rate limiting per session, `device_id`, and IP on `POST /api/guest/session`, `POST /api/guest/tickets/lookup`, and Socket.IO signaling handshake/events.
   - Wondr Refresh Token reuse theft detection (`CB_REFRESH_TOKEN.replaced_by`).

---

## 10. Product & Architecture Decisions Checklist (Resolving PDF Pages 11–12)

The VoIP Architecture PDF (Pages 11–12) listed 6 open items (*"Hal yang perlu dikonfirmasi"*). This PRD establishes the following concrete baselines:

| # | Open Question in Architecture PDF | PRD Baseline Decision | Owner |
| --- | --- | --- | --- |
| **1** | **Media Server (`mediasoup` vs `Janus`)** | **`mediasoup`** recommended as primary choice (first-class TypeScript/Node/Bun control API, lightweight per-room audio router + `PlainTransport`/recorder for SFU audio recording). | Engineering |
| **2** | **Queue Service (`Redis` vs `RabbitMQ`)** | **Stage 1 (MVP):** Oracle transactional priority query (`ix_call_status`).<br/>**Stage 2 (Scale):** **Redis (`Bun.redis`)** Sorted Set (score = priority tier + `queued_at`) because Redis simultaneously serves live Agent presence and the Socket.IO multi-instance adapter. | Engineering |
| **3** | **Event Bus (`Kafka` from Day 1 vs Later)** | **Start with Oracle (`CALL_EVENT` / `TICKET_EVENT`) + in-process Event Emitter → SSE** in Stage 1; introduce **Kafka** in Stage 2 when external consumers (Data Warehouse analytics, Enterprise Fraud alerting) join. | Engineering |
| **4** | **Queue Timeout, Reconnect Grace Period, & Max Retries** | • **Agent Ring Timeout:** `30s` → call keeps original `queued_at` spot; unresponsive agent set to `AWAY`.<br/>• **Max Queue Wait (`MISSED`):** `180s (3m)` Emergency (`BLOCK_CARD`, `FRAUD_REPORT`, `FAILED_TRANSACTION`); `300s (5m)` Standard → offers Callback / Ticket.<br/>• **Reconnect Grace Period (*Masa Tenggang*):** `45s` (up to `3` automatic ICE/TURN retries: `2s, 5s, 10s`) before marking `FAILED`.<br/>• **Agent Wrap-Up (`WRAP_UP`):** `30s` post-call note/ticket buffer. | **Product (Confirmed in PRD)** |
| **5** | **Recording Consent Proof & Retention Period** | Active **Button 1** Socket.IO `consent` with single-use `nonce` + SHA-256 `text_hash` stored in `RECORDING_CONSENT`. Proposed encrypted retention: **5 years** for calls involving banking actions (`CARD_BLOCKED`, `FRAUD_REPORTED`) and **1 year** for general inquiries, subject to BNI Legal/Compliance & OJK sign-off.<br/>**Implemented:** one retention period for every recording, `RECORDING_RETENTION_DAYS` (default **365**, allowed 1–3650). `retain_until = stopped_at + RECORDING_RETENTION_DAYS` is fixed when the recording is stored (changing the env var affects new recordings only); a sweep then deletes the audio object and sets `purged_at` (playback answers `410`, metadata and access log stay). The per-category split above (5 years for banking actions) is **not** implemented yet. | Legal & Compliance |
| **6** | **Guest Verification Questions & Authority** | Standardized to **3 Core Banking fields** (`phone`, `birth_date`, `mother_maiden_name` via `/mb/customers/verify`, `db-spec.md` §9), max **3 failed attempts** (`Rule #6`) before locking `verification_status = 'FAILED'` and alerting Supervisor via SSE. Owned by BNI Fraud & Operations Policy. | Product & Risk |

---

## 11. Phased Delivery Roadmap

| Phase | Backend Status | Scope | Key Deliverables |
| --- | --- | --- | --- |
| **Phase 1 — Core VoIP & SFU MVP** | ✅ Done & Verified | End-to-end Guest & Auth VoIP calling + Core Banking protective actions | • JWT Auth (`staff`, `guest`, `wondr` JWKS, scoped `callToken`) + `core-sim`<br/>• Local `coturn` + `mediasoup` SFU (`sfu/`) + Socket.IO Signaling (`call_uuid` rooms + 4-case reconnect + Button-1 Consent)<br/>• Call & Agent lifecycle (`WRAP_UP`, No-answer `AWAY`, 3-strike Verification, Card Block, Fraud Report, Admin Staff CRUD)<br/>• *Frontend (Mobile + Web) integrates via `/api/**` + `docs/realtime-api.md`* |
| **Phase 1.5 — Mini-Ticket & Supervisor SSE** | ✅ Done & Verified | Post-call case tracking + Read-only SSE Wallboard | • Versioned migrations `V1`–`V4` (`TICKET`, `TICKET_EVENT`, `CONSENT_TEXT`, `RECORDING_CONSENT`, `SUPERVISOR`, active-call unique indexes)<br/>• Agent/Supervisor Mini-Ticket CRUD + 5-phase SLA pause/resume + Customer `/api/me/tickets*` 3-step tracker + Guest Lookup + Caller Callback<br/>• Supervisor Read-Only SSE Wallboard (`GET /api/dashboard/stream`), Failed-Verification & Fraud Alerts, Snapshot, & Callbacks Queue<br/>• Full Postman Reference + Automated E2E Runner (`postman/`) |
| **Phase 2 — SFU Recording, Telemetry & Redis Scale** | 🚧 Recording ✅ Done & Verified (`V6`); telemetry & Redis ⬜ Planned | `V2__phase2.sql` + `V6__recording_access_and_retention.sql` + SFU Recording + Redis Queue/Adapter | • ✅ Consent-gated SFU audio recording (Ogg Opus, stereo by default; `mono`/`blend` via `SFU_RECORDING_CHANNELS`) to encrypted object storage (RustFS, AES-256-GCM, [`rustfs-setup.md`](rustfs-setup.md)) + Supervisor audited synchronized player, Admin compliance view, `RECORDING_ACCESS` audit, retention purge, REC indicator (`recording_state`) on both sides; verified end to end by `bun run e2e:recording`<br/>• Post-call 1–5★ `CALL_FEEDBACK` & Data Quota Used (`MB`) receipt + `CALL_QUALITY` (`DIRECT` vs `RELAY` diagnostics)<br/>• `Bun.redis` Sorted-Set Queue, Live Agent State, & Socket.IO Redis Adapter behind sticky-session Load Balancer |
| **Phase 3 — Kafka & Intelligent Automation** | ⬜ Planned | Event Bus Fan-out, AI Co-pilot & Biometric Step-Up | • Kafka cluster for enterprise Audit/Analytics/Fraud consumers<br/>• In-call wondr Biometric/Push verification + AI Call Summary & Ticket auto-drafting |
