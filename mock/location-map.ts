// The caller's position on a Leaflet map (agent workspace). One position at a time, no history.
import * as L from "leaflet";

export type CallerLocationEvent = {
  latitude: number;
  longitude: number;
  accuracy: number | null;
  capturedAt: string;
  sharedAt: string;
};

// Loading tiles tells OpenStreetMap roughly which area is viewed: fine for the mock, production needs an approved provider.
const TILE_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
const ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
const ZOOM = 16;

export function makeLocationMap(container: HTMLElement): { show(location: CallerLocationEvent): void; clear(): void } {
  let map: L.Map | null = null;
  let layers: L.Layer[] = [];

  function clear(): void {
    for (const layer of layers) layer.remove();
    layers = [];
  }

  return {
    /** Call after the container's card is visible: Leaflet sizes itself from the element. */
    show({ latitude, longitude, accuracy }) {
      if (!map) {
        map = L.map(container);
        L.tileLayer(TILE_URL, { maxZoom: 19, attribution: ATTRIBUTION }).addTo(map);
      }
      const target = map;
      clear();
      target.invalidateSize();
      // No animation: a pan still running when the card is hidden breaks the next setView.
      target.setView([latitude, longitude], ZOOM, { animate: false });
      // Vector layers only, so no marker image files have to be served.
      if (accuracy !== null) layers.push(L.circle([latitude, longitude], { radius: accuracy, weight: 1 }).addTo(target));
      layers.push(L.circleMarker([latitude, longitude], { radius: 7, weight: 2, fillOpacity: 0.9 }).addTo(target));
    },
    clear,
  };
}
