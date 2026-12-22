import { beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";

// The agent's caller-location map: created on the first position, moved on the next, emptied between calls.

type Layer = { kind: "marker" | "circle"; latLng: [number, number]; radius?: number; removed: boolean };
let maps: { view: [number, number] | null; invalidated: number }[] = [];
let layers: Layer[] = [];
let tiles: { url: string; attribution: string }[] = [];

function layer(kind: Layer["kind"], latLng: [number, number], radius?: number) {
  const l: Layer = { kind, latLng, radius, removed: false };
  layers.push(l);
  const api = { addTo: () => api, remove: () => void (l.removed = true) };
  return api;
}

mock.module("leaflet", () => ({
  map: () => {
    const m = { view: null as [number, number] | null, invalidated: 0 };
    maps.push(m);
    const api = {
      setView: (latLng: [number, number]) => ((m.view = latLng), api),
      invalidateSize: () => ((m.invalidated += 1), api),
    };
    return api;
  },
  tileLayer: (url: string, opts: { attribution: string }) => {
    tiles.push({ url, attribution: opts.attribution });
    const api = { addTo: () => api };
    return api;
  },
  circleMarker: (latLng: [number, number]) => layer("marker", latLng),
  circle: (latLng: [number, number], opts: { radius: number }) => layer("circle", latLng, opts.radius),
}));

let makeLocationMap: typeof import("../../mock/location-map").makeLocationMap;
beforeAll(async () => {
  ({ makeLocationMap } = await import("../../mock/location-map"));
});
beforeEach(() => {
  maps = [];
  layers = [];
  tiles = [];
});

const at = (latitude: number, longitude: number, accuracy: number | null = 12) => ({
  latitude,
  longitude,
  accuracy,
  capturedAt: "2026-12-22T04:00:00.000Z",
  sharedAt: "2026-12-22T04:00:01.000Z",
});
const visible = () => layers.filter((l) => !l.removed);
const container = {} as HTMLElement;

describe("makeLocationMap", () => {
  test("creates the map only on the first position", () => {
    const map = makeLocationMap(container);
    expect(maps).toHaveLength(0);
    map.show(at(-6.2023, 106.8186));
    map.show(at(-6.21, 106.82));
    expect(maps).toHaveLength(1);
    expect(maps[0]!.view).toEqual([-6.21, 106.82]);
    expect(maps[0]!.invalidated).toBe(2);
    expect(tiles).toEqual([{ url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png", attribution: expect.stringContaining("OpenStreetMap") }]);
  });

  test("draws the position with its accuracy circle and replaces both on an update", () => {
    const map = makeLocationMap(container);
    map.show(at(-6.2023, 106.8186));
    map.show(at(-6.21, 106.82, 30));
    expect(visible().map((l) => [l.kind, l.latLng, l.radius])).toEqual([
      ["circle", [-6.21, 106.82], 30],
      ["marker", [-6.21, 106.82], undefined],
    ]);
  });

  test("draws no circle without an accuracy", () => {
    makeLocationMap(container).show(at(-6.2023, 106.8186, null));
    expect(visible().map((l) => l.kind)).toEqual(["marker"]);
  });

  test("clear removes both layers", () => {
    const map = makeLocationMap(container);
    map.show(at(-6.2023, 106.8186));
    map.clear();
    expect(visible()).toEqual([]);
  });
});
