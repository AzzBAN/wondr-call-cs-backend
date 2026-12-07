/** Stands in for the realtime use cases: a fixed session, so route tests do not need tokens or an SFU. */
export const FAKE_SESSION = {
  callToken: "call-token",
  expiresAt: new Date("2026-12-07T09:00:00Z"),
  signalingPath: "/ws/signaling",
  iceServers: [{ urls: ["turn:turn.test:3478"], username: "1:staff-1", credential: "secret-credential" }],
  iceExpiresAt: new Date("2026-12-07T09:00:00Z"),
  reconnect: { graceSec: 45, retryDelaysMs: [2000, 5000, 10000] },
};

export const fakeRealtime = {
  async issueSession() {
    return FAKE_SESSION;
  },
};
