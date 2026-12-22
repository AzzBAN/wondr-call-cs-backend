// "Bagikan lokasi" (mobile client): one position per tap, sent to the caller's own call. Sharing is optional, so every
// failure ends in a notice and never reaches the call flow. Coordinates are never logged.

export type SharedPosition = { latitude: number; longitude: number; accuracy: number | null; capturedAt: string };
export type ShareTarget = { uuid: string; token: string };

export type LocationSharerDeps = {
  locate(): Promise<SharedPosition>;
  /** The caller's call that is still running, or null. */
  currentCall(): ShareTarget | null;
  send(target: ShareTarget, position: SharedPosition): Promise<unknown>;
  notify(message: string, kind: "info" | "warn"): void;
  now?: () => number;
};

/** How long a position tapped before calling stays good: any later and it may no longer be where the caller is. */
const PENDING_TTL_MS = 60_000;

export function makeLocationSharer({ locate, currentCall, send, notify, now = Date.now }: LocationSharerDeps) {
  let pending: { position: SharedPosition; expiresAt: number } | null = null;
  const shared = new Set<string>();
  const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

  async function deliver(target: ShareTarget, position: SharedPosition): Promise<void> {
    try {
      await send(target, position);
      shared.add(target.uuid);
      notify("📍 Lokasi terkirim", "info");
    } catch (err) {
      notify(`Gagal mengirim lokasi: ${reason(err)}`, "warn");
    }
  }

  /** Sends the position kept from before the call, unless it has expired, then forgets it. */
  async function flush(target: ShareTarget): Promise<void> {
    const kept = pending;
    pending = null;
    if (!kept) return;
    if (now() > kept.expiresAt) return notify("Lokasi sudah kedaluwarsa, ketuk Bagikan lokasi lagi", "warn");
    await deliver(target, kept.position);
  }

  return {
    flush,
    sharedWith: (callUuid: string): boolean => shared.has(callUuid),
    async share(): Promise<void> {
      const callAtTap = currentCall();
      let position: SharedPosition;
      try {
        position = await locate();
      } catch (err) {
        notify(`Lokasi tidak tersedia: ${reason(err)}`, "warn");
        return;
      }
      const call = currentCall();
      if (call) return deliver(call, position);
      // Tapped during a call that has ended since: keeping it would send it with the next call.
      if (callAtTap) return;
      pending = { position, expiresAt: now() + PENDING_TTL_MS };
      notify("📍 Lokasi akan dikirim saat panggilan dimulai", "info");
    },
  };
}

/** `navigator.geolocation` as a promise. Browsers allow it only on HTTPS or `localhost`. */
export function browserLocate(): Promise<SharedPosition> {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error("Browser tidak mendukung lokasi"));
    navigator.geolocation.getCurrentPosition(
      ({ coords, timestamp }) =>
        resolve({
          latitude: coords.latitude,
          longitude: coords.longitude,
          accuracy: coords.accuracy ?? null,
          capturedAt: new Date(timestamp).toISOString(),
        }),
      (err) => reject(new Error(err.message || `Geolocation error ${err.code}`)),
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 0 },
    );
  });
}
