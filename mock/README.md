# wondr Care · Interactive Mockup (`mock/`)

Two complete interactive views wired directly to the real Phase 1 + Phase 1.5 backend (`:3000`), `core-sim` (`:4000`), `mediasoup` SFU (`:4100`), and `coturn` (`:3478`):

1. **Full Agents Workspace** (`http://localhost:5173/agent`) — Staff login (Agent, Supervisor, Admin), 5-state availability (`WRAP_UP` + Ready Now), Socket.IO incoming call screen-pop, real 2-way WebRTC voice + VU meters, guest verification in three steps (see below), debit card blocking, fraud reporting, call audit timeline, Mini-Ticket creation & triage board, live Supervisor SSE wallboard + real-time alerts, callbacks queue, Admin staff management, a REC badge driven by the `recording_state` signaling event, a **Caller location** map (Leaflet; shown once an answered call's caller shares, cleared when the call ends), and a **Recordings** tab (Supervisor + Admin: list, metadata, event timeline with offsets, access log; Supervisor only: audited `<audio>` player via `recording-url`, click a timeline event to seek. Admin gets no player, since the backend answers `403`).
2. **Full Client View** (`http://localhost:5173/client`) — wondr Mobile frame with Guest & Authenticated Wondr RS256 modes, contextual transaction deep-linking, priority waiting room + callback ticket, real 2-way WebRTC voice (Direct or forced `coturn` relay), Button-1 recording consent with a REC pill that lights only while `recording_state` is active, live action cards (`card_blocked`, `ticket_created`), 3-step Mini-Ticket progress tracker + reply, Guest ticket lookup, Call History, and an optional **Bagikan lokasi** button (before or during a call).

## Guest verification in three steps

The agent's **Customer 360 & Core Banking** card opens one step at a time (`verification-steps.ts` holds the rule). A logged-in caller sees no steps.

1. **Identity**: phone, birth date and mother's maiden name. A match opens tickets.
2. **Transaction check**: the caller's account number or the last 4 digits of a card shows their latest transactions. The agent asks about a recent one and presses **Confirm caller** or **Doesn't match**. Needed only to block a card or report fraud, whatever the call reason is.
3. **Card and fraud actions**.

Three failed attempts in total, over both checks, lock the call and alert the supervisor. Demo as a guest with the seed data:

| Show | How |
| --- | --- |
| The normal flow | **Fill SIM-CIF-03**, then **Fill card 0003**. One transaction is under 24 hours old, so it carries the warning |
| No recent transactions | Phone `080000000002`, birth date `1994-04-12`, mother's name `Ibu Simulasi 2`, then card `0002` |
| A wrong account or card | Any other number in step 2 |

For the frontend team: [`docs/fe-transaction-check.md`](../docs/fe-transaction-check.md).

## Caller location

- **Bagikan lokasi** sends one position per tap (`navigator.geolocation`). Tapped before a call, it is kept for one minute and sent when the call is created (or when **Sambung Ulang** rejoins a running one); after that it is dropped and you tap again. Tapped during a call, it is sent at once. Denying the permission or a GPS timeout only shows a toast.
- Browsers allow geolocation only on **HTTPS** or `localhost`: on a phone, use the Cloudflare tunnel below, not the LAN IP.
- The agent's map images load from **OpenStreetMap** (`TILE_URL` in `location-map.ts`), which tells OSM roughly which area is viewed. Fine for the mock; production needs a tile provider approved by the bank.

## UI kit

Styled with [Astabyte UI](https://ui.astabyte.com) (plain HTML + CSS build, v0.14.0, MIT), vendored at `vendor/asta-ui/asta.css` and served as `/asta.css` so the mockup works offline and in Docker. `shared/styles.css` holds the wondr theme (teal brand, BNI orange accent, light and dark) and draws the classes that `agent.ts` / `client.ts` render at runtime (`btn`, `badge`, `alert-box`…) in the Astabyte style. `shared/theme.js` sets the theme before first paint; the moon/sun button toggles it.

## Running

1. Start local `coturn` and all backend services:
   ```bash
   bun run turn:up
   bun run dev:all
   ```
   *(Ensure `http://localhost:5173` is listed in `CORS_ORIGINS` in `.env`.)*
   For call recording also run `bun run storage:up` and set `RECORDING_ENABLED=true` with the S3/key variables ([`docs/rustfs-setup.md`](../docs/rustfs-setup.md)); without it calls still work, the REC badge just never lights up.
2. Start the mockup server:
   ```bash
   bun run dev:mock
   ```
3. Open `http://localhost:5173/` (or open `/agent` and `/client` side-by-side in two Chrome tabs — use headphones on a single laptop to prevent audio feedback).

## Opening on Your Phone (Same Wi-Fi + Real Microphone)

Mobile browsers require **HTTPS** for microphone access (`getUserMedia`). `mock/server.ts` automatically reverse-proxies `/api/**`, `/wondr/**`, and `/ws/signaling` (HTTP + WebSocket) on the same origin, so one Cloudflare quick tunnel gives your phone trusted HTTPS with zero extra config:

```bash
# Terminal 3 (while `bun run dev:all` and `bun run dev:mock` are running):
cloudflared tunnel --url http://localhost:5173
```

Open the printed `https://<random>.trycloudflare.com/client` URL on your phone (connected to the same Wi-Fi as your Mac so WebRTC audio reaches the SFU directly on your LAN IP) and keep `http://localhost:5173/agent` open on your Mac!
