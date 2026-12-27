### 1. Mobile App Features (wondr Customer Module)

- **Guest Mode Call (No Login Required):** Call CS directly from the login/welcome screen (for `LOGIN_ISSUE`, `BLOCK_CARD`, `FRAUD_REPORT`, `FAILED_TRANSACTION`, `GENERAL`) using a rate-limited 15-minute Guest JWT (one button per call reason, no name or phone needed).
- **Authenticated Mode Call (Logged-In):** One-tap calling using the customer's Wondr JWT (`cif_number` auto-linked, zero redundant verbal identity checks), plus contextual deep-linking from failed transactions or card screens.
- **Pre-Call Readiness & Security Guard:** Anti-fraud reminder (never share PIN/OTP/CVV), mic/network check, estimated data usage, and single-active-call guard (rejoin active call if already in progress).
- **Priority Queue Waiting Room:** Live queue position (_"Anda antrean ke-2"_), emergency fast-track for `BLOCK_CARD`, `FRAUD_REPORT` & `FAILED_TRANSACTION`, caller cancel anytime, and **Smart Queue Callback / Retry** if wait times out (`MISSED`).
- **In-App VoIP Call & Auto-Reconnect:** Zero-_pulsa_ WebRTC audio routed via SFU + `coturn` relay fallback, mute/speaker controls, live call timer, and separate Socket/Media auto-reconnect across Wi-Fi ↔ Cellular switches.
- **In-Call "Tombol 1" Recording Consent:** Explicit in-call consent prompt; SFU only starts recording if the customer presses **1 / Agree** (if declined, the call still continues unrecorded).
- **In-Call Live Visual Action Cards:** Real-time cards pushed to the caller's screen when an Agent blocks a card (`block_ref`) or creates a follow-up ticket (`ticket_number`).
- **Post-Call Receipt, Data Quota Used & CSAT:** Summary showing duration, **data quota used (MB)**, card-block/ticket references, and a 1–5★ rating + comment (`CALL_FEEDBACK`).
- **Customer Mini-Ticket Tracker & Call History:**
  - _Authenticated:_ View all past calls and track active/completed tickets with a 3-step progress bar.
  - _Guest:_ Check ticket status from the login screen using `ticket_number` + matching `phone`.

---

### 2. Web App Features (CS Staff Workspace)

#### **A. Agent Console**

- **Availability Status Bar:** Switch between `OFFLINE`, `AVAILABLE`, `AWAY`, plus system-managed `BUSY` and a 30s post-call `WRAP_UP` buffer (longest-idle routing).
- **Incoming Call Screen-Pop (30s Timer):** Ringing alert with priority badge (`BLOCK_CARD`/`FRAUD_REPORT`/`FAILED_TRANSACTION`), caller mode (`AUTHENTICATED` vs `GUEST`), queue wait time, and **Answer / Reject** controls (auto-timeouts return call to original queue position and set unresponsive agents to `AWAY`).
- **Customer 360 & Zero-Knowledge Verification:**
  - Instant customer profile + history + open tickets for `AUTHENTICATED` callers.
  - 3-strike Core Banking verification (`phone`, `birth_date`, `mother_maiden_name`) for `GUEST` callers—nothing sensitive stored in CS DB.
- **Protective Core Banking Actions (Logged-In, or Verified Guest after the Transaction Check):**
  - View customer's masked debit cards and execute **Instant Card Block** (`LOST`, `STOLEN`, `FRAUD`, `OTHER`) returning `block_ref`.
  - Log **Fraud Reports** (`FRAUD_REPORTED`).
  - Guest scope guardrail: verified guests get protective actions only (no unblock/transfers/phone change).
- **Call Notes, Live Audit Timeline & 1-Click Ticket Creation:** Real-time `CALL_EVENT` log, `agent_notes`, and quick drawer to open a follow-up Mini-Ticket during or right after the call.

#### **B. Supervisor Dashboard**

- **Live Floor Wallboard (Read-Only SSE):** Real-time queue depth (Emergency vs Standard), SLA breach alerts, active calls, missed/abandoned rates, AHT, and live Agent status grid (with force-offline control).
- **Security & Fraud Watchlist:** Real-time alerts for `VERIFICATION_FAILED` (3 failed checks) and `FRAUD_REPORTED` calls.
- **Missed & Dropped Call Recovery Queue:** Actionable callback list for `MISSED` and `FAILED` calls.
- **QA, Recordings & VoIP Diagnostics (Phase 2):** Audited playback of consent-verified SFU recordings synced with call events, low-rating (`1★–2★`) recovery inbox, and WebRTC network stats (`DIRECT` vs `RELAY`, RTT, jitter, packet loss).
- **Ticket Escalation & SLA Board:** View overdue/unassigned tickets and reassign across staff.

#### **C. Admin Portal**

- **Staff & Agent Management:** Create, update, and soft-deactivate (`is_active = 0`) `AGENT`, `SUPERVISOR`, and `ADMIN` accounts (`employee_code` generated for agents).
- **Reports & Data Integrity:** Call summary reports (`CS_LAP_RINGKASAN`), business-rule compliance check (`CS_CEK_VALIDASI`), unpaired Core Banking customer check (`CS_LAP_TANPA_PASANGAN`), and global audit log explorer.
- **Operational Config:** Manage timeouts (ring `30s`, queue wait, reconnect grace `45s`), guest rate limits, and service health checks.

---

### 3. Mini-Ticket System (Follow-Up Case Tracking)

- **Purpose:** Tracks issues that cannot be resolved during the call (`LOGIN_ISSUE`, `CARD_REPLACEMENT`, `FRAUD_INVESTIGATION`, `TRANSACTION_DISPUTE`, `GENERAL`).
- **Phases:** 5 backend statuses (`CREATED` → `IN_PROGRESS` ⇄ `WAITING_CUSTOMER` → `COMPLETED` / `CANCELLED`) displayed as a simple **3-Step Progress Tracker** on Mobile (`Dibuat` → `Diproses` \[with _"Butuh Konfirmasi Anda"_ action when `WAITING_CUSTOMER`] → `Selesai`).
- **Dual Notes & Notifications:** Public customer-visible progress updates + internal staff-only investigation notes, with push notifications on status changes and downloadable proof/receipts.

---

### 4. Core Backend & VoIP Infrastructure

- **Wondr Core Simulator (`core-sim`) & Auth:** Customer Wondr login, RS256 JWKS, rotating refresh tokens with reuse detection, Core Banking `/mb/**` endpoints, Staff JWT login, and rate-limited Guest session tokens.
- **VoIP Media & Signaling:** Socket.IO signaling rooms (`call_uuid`) with scoped `callToken`, `mediasoup` (or `Janus`) SFU for 2-leg audio + consent-gated recording, and `coturn` STUN/TURN with ephemeral HMAC credentials.
- **Scale & Observability (Phased):** Oracle `CS_APP` append-only audit store (`CALL_EVENT`, `RECORDING_CONSENT`, `TICKET_EVENT`), expanding to Redis (queue/presence/Socket.IO adapter) and Kafka (multi-consumer event bus) as load scales.
