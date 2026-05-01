import { useEffect, useMemo, useState } from "react";
import DeckGL from "@deck.gl/react";
import {
  AmbientLight,
  COORDINATE_SYSTEM,
  DirectionalLight,
  LightingEffect,
  WebMercatorViewport,
  type Layer,
  type MapViewState,
  type PickingInfo,
} from "@deck.gl/core";
import { PointCloudLayer } from "@deck.gl/layers";
import { SimpleMeshLayer } from "@deck.gl/mesh-layers";
import type { StyleSpecification } from "maplibre-gl";
import MapLibreMap from "react-map-gl/maplibre";
import "maplibre-gl/dist/maplibre-gl.css";
import "./App.css";

const MAP_STYLE: StyleSpecification = {
  version: 8,
  sources: {
    satellite: {
      type: "raster",
      tiles: [
        "https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
      ],
      tileSize: 256,
      attribution:
        "Tiles &copy; Esri, Maxar, Earthstar Geographics, and the GIS User Community",
    },
  },
  layers: [
    {
      id: "satellite",
      type: "raster",
      source: "satellite",
    },
  ],
};

const INITIAL_VIEW_STATE: MapViewState = {
  longitude: 29.407465,
  latitude: 50.189442,
  zoom: 11,
  pitch: 60,
  bearing: 25,
};

// Lighting setup — keeps relief readable from any orbit angle.
const ambientLight = new AmbientLight({
  color: [255, 255, 255],
  intensity: 0.55,
});

const sunLight = new DirectionalLight({
  color: [255, 245, 225],
  intensity: 1.6,
  direction: [-1, -2, -3],
});

const fillLight = new DirectionalLight({
  color: [180, 200, 230],
  intensity: 0.45,
  direction: [1, 1, -1],
});

const lightingEffect = new LightingEffect({
  ambientLight,
  sunLight,
  fillLight,
});

const TERRAIN_MATERIAL = {
  ambient: 0.4,
  diffuse: 0.85,
  shininess: 8,
  specularColor: [40, 40, 40] as [number, number, number],
};

type Instance = { position: [number, number, number] };

// SimpleMeshLayer expects an array of instances. We render a single instance
// per chunk, with the mesh positions already in METER_OFFSETS from the chunk
// coordinateOrigin, so getPosition is just [0,0,0].
const SINGLE_INSTANCE: Instance[] = [{ position: [0, 0, 0] }];

type Bounds = { west: number; south: number; east: number; north: number };

type ViewportSize = { width: number; height: number };

type ElevationRange = { min: number; max: number };

type BufferSpec = { url: string; type: string; size: number };

type MeshChunk = {
  id: string;
  vertexCount: number;
  triangleCount: number;
  coordinateOrigin: [number, number, number];
  bounds: Bounds;
  elevation: ElevationRange;
  buffers: {
    positions: BufferSpec;
    indices: BufferSpec;
    normals: BufferSpec;
    colors: BufferSpec;
  };
  lodLevel?: number;
  aggregationSize?: number;
};

type PointCloudChunk = {
  id: string;
  pointCount: number;
  coordinateOrigin: [number, number, number];
  bounds: Bounds;
  elevation: ElevationRange;
  lodLevel?: number;
  sampleStep?: number;
  buffers: {
    positions: BufferSpec;
    colors: BufferSpec;
    elevations: BufferSpec;
  };
};

type MeshLod = {
  level: number;
  aggregationSize: number;
  resolutionMeters: number;
  vertexCount: number;
  triangleCount: number;
  chunks: MeshChunk[];
};

type PointCloudLod = {
  level: number;
  sampleStep: number;
  resolutionMeters: number;
  pointCount: number;
  chunks: PointCloudChunk[];
};

type MeshTerrainManifest = {
  format: "terrain-mesh-v1";
  source?: { coverage?: string };
  display?: { elevationExaggeration?: number };
  bounds: Bounds;
  elevation: ElevationRange;
  lods?: MeshLod[];
  chunks?: MeshChunk[];
};

type PointCloudManifest = {
  format: "satellite-point-cloud-v1";
  source?: { coverage?: string };
  display?: { elevationExaggeration?: number };
  bounds: Bounds;
  elevation: ElevationRange;
  lods?: PointCloudLod[];
  chunks?: PointCloudChunk[];
};

type TerrainManifest = MeshTerrainManifest | PointCloudManifest;
type TerrainChunk = MeshChunk | PointCloudChunk;

type LoadedMesh = MeshChunk & {
  mesh: {
    attributes: {
      POSITION: { value: Float32Array; size: 3 };
      NORMAL: { value: Float32Array; size: 3 };
      COLOR_0: { value: Uint8Array; size: 4; normalized: true };
    };
    indices: { value: Uint32Array; size: 1 };
  };
  // Original-frame positions, kept for hover lookup since deck.gl
  // info.coordinate[2] returns the unprojected ground plane z (=0),
  // not the true mesh elevation at the picked vertex.
  positionsView: Float32Array;
};

type LoadedPointCloud = PointCloudChunk & {
  positionsView: Float32Array;
  colorsView: Uint8Array;
  elevationsView: Float32Array;
};

type LoadedChunk = LoadedMesh | LoadedPointCloud;

type HoverInfo = {
  x: number;
  y: number;
  lon: number;
  lat: number;
  elevation: number;
};

function App() {
  const [viewState, setViewState] = useState<MapViewState>(INITIAL_VIEW_STATE);
  const [viewportSize, setViewportSize] =
    useState<ViewportSize>(getWindowViewportSize);
  const [manifest, setManifest] = useState<TerrainManifest | null>(null);
  const [loaded, setLoaded] = useState<Record<string, LoadedChunk>>({});
  const [hoverInfo, setHoverInfo] = useState<HoverInfo | null>(null);
  const [status, setStatus] = useState("Завантаження terrain manifest…");

  useEffect(() => {
    const onResize = () => setViewportSize(getWindowViewportSize());
    window.addEventListener("resize", onResize);

    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    let cancelled = false;

    fetch("/terrain/points.json")
      .then((response) => {
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }

        return response.json() as Promise<TerrainManifest>;
      })
      .then((data) => {
        if (cancelled) {
          return;
        }

        if (
          data.format !== "terrain-mesh-v1" &&
          data.format !== "satellite-point-cloud-v1"
        ) {
          setStatus(
            `Невідомий формат terrain (${String(
              (data as { format?: string }).format,
            )}). Перезапусти "npm run seed:map" або "npm run seed:elevation-test".`,
          );

          return;
        }

        setManifest(data);
        setViewState((current) => ({
          ...current,
          longitude: (data.bounds.west + data.bounds.east) / 2,
          latitude: (data.bounds.south + data.bounds.north) / 2,
          zoom: getBoundsZoom(data.bounds),
        }));
        setStatus(
          `Manifest: ${countChunks(data)} chunks · ${getManifestKind(data)} · висота ${data.elevation.min.toFixed(0)}..${data.elevation.max.toFixed(0)} м`,
        );
      })
      .catch((err: unknown) => {
        setStatus(`Помилка manifest: ${describe(err)}`);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const visibleChunks = useMemo(() => {
    if (!manifest) {
      return [];
    }

    const chunks = getActiveChunks(manifest, viewState);

    if (chunks.length === 0) {
      return [];
    }

    if (manifest.source?.coverage === "local") {
      return chunks;
    }

    const viewportBounds = getViewportBounds(viewState, viewportSize);
    const chunksInViewport = chunks.filter((chunk) =>
      boundsIntersect(chunk.bounds, viewportBounds),
    );
    const visible = chunksInViewport.length > 0 ? chunksInViewport : chunks;

    return [...visible]
      .sort(
        (a, b) =>
          chunkDistance(a, viewState) - chunkDistance(b, viewState),
      );
  }, [manifest, viewState, viewportSize]);

  useEffect(() => {
    setLoaded((current) => retainLoadedChunks(current, visibleChunks));
  }, [visibleChunks]);

  useEffect(() => {
    if (!manifest || visibleChunks.length === 0) {
      return;
    }

    let cancelled = false;
    const visibleIds = new Set(visibleChunks.map((chunk) => chunk.id));
    const missing = visibleChunks.find((chunk) => !loaded[chunk.id]);

    if (!missing) {
      return;
    }

    loadTerrainChunk(missing)
      .then((terrainChunk) => {
        if (cancelled) {
          return;
        }

        setLoaded((current) => {
          const next: Record<string, LoadedChunk> = {};

          for (const [id, chunk] of Object.entries(current)) {
            if (visibleIds.has(id)) {
              next[id] = chunk;
            }
          }

          next[terrainChunk.id] = terrainChunk;

          return next;
        });
        setStatus(
          `LOD ${getActiveLodLabel(manifest, viewState)} · ${
            Object.keys(loaded).length + 1
          }/${visibleChunks.length} chunks · ${describeLoadedChunk(terrainChunk)} у ${terrainChunk.id}`,
        );
      })
      .catch((err: unknown) => {
        setStatus(`Помилка chunk ${missing.id}: ${describe(err)}`);
      });

    return () => {
      cancelled = true;
    };
  }, [loaded, manifest, viewState, visibleChunks]);

  const layers = useMemo<Layer[]>(() => {
    if (!manifest) {
      return [];
    }

    const nextLayers: Layer[] = [];

    for (const chunk of visibleChunks) {
      const loadedChunk = loaded[chunk.id];
      if (!loadedChunk) {
        continue;
      }

      if (isLoadedMesh(loadedChunk)) {
        nextLayers.push(
          new SimpleMeshLayer<Instance>({
            id: `terrain-mesh-${chunk.id}`,
            data: SINGLE_INSTANCE,
            mesh: loadedChunk.mesh,
            coordinateSystem: COORDINATE_SYSTEM.METER_OFFSETS,
            coordinateOrigin: loadedChunk.coordinateOrigin,
            getPosition: (d: Instance) => d.position,
            getColor: [255, 255, 255, 255],
            material: TERRAIN_MATERIAL,
            pickable: true,
          }),
        );
        continue;
      }

      nextLayers.push(
        new PointCloudLayer({
          id: `terrain-points-${loadedChunk.id}`,
          data: {
            length: loadedChunk.pointCount,
            attributes: {
              getPosition: { value: loadedChunk.positionsView, size: 3 },
              getColor: { value: loadedChunk.colorsView, size: 4 },
            },
          },
          coordinateSystem: COORDINATE_SYSTEM.METER_OFFSETS,
          coordinateOrigin: loadedChunk.coordinateOrigin,
          pointSize: 3,
          pickable: true,
        }),
      );
    }

    return nextLayers;
  }, [manifest, visibleChunks, loaded]);

  return (
    <main className="app-shell">
      <DeckGL
        controller
        layers={layers}
        effects={[lightingEffect]}
        viewState={viewState}
        onViewStateChange={({ viewState: next }) =>
          setViewState(next as unknown as MapViewState)
        }
        onHover={(info: PickingInfo) => {
          if (
            !info.coordinate ||
            typeof info.layer?.id !== "string"
          ) {
            setHoverInfo(null);
            return;
          }

          const isMeshLayer = info.layer.id.startsWith("terrain-mesh-");
          const isPointLayer = info.layer.id.startsWith("terrain-points-");
          if (!isMeshLayer && !isPointLayer) {
            setHoverInfo(null);
            return;
          }

          const chunkId = info.layer.id.replace(
            /^(terrain-mesh-|terrain-points-)/,
            "",
          );
          const terrainChunk = loaded[chunkId];
          const exaggeration =
            manifest?.display?.elevationExaggeration ?? 1;
          const elevation =
            terrainChunk && isLoadedMesh(terrainChunk)
              ? sampleMeshElevation(
                  terrainChunk,
                  info.coordinate[0],
                  info.coordinate[1],
                  exaggeration,
                )
              : samplePointCloudElevation(terrainChunk, info.index);
          setHoverInfo({
            x: info.x,
            y: info.y,
            lon: info.coordinate[0],
            lat: info.coordinate[1],
            elevation,
          });
        }}
      >
        <MapLibreMap reuseMaps mapStyle={MAP_STYLE} />
      </DeckGL>

      <section className="hud">
        <p className="eyebrow">deck.gl terrain</p>
        <h1>
          {manifest?.format === "satellite-point-cloud-v1"
            ? "Satellite point cloud"
            : "Terrain mesh"}
        </h1>
        <p>{status}</p>
        <p className="hint">Наведи курсор на рельєф, щоб побачити висоту.</p>
      </section>

      {hoverInfo ? (
        <div
          className="tooltip"
          style={{
            transform: `translate(${hoverInfo.x + 12}px, ${hoverInfo.y + 12}px)`,
          }}
        >
          <strong>{hoverInfo.elevation.toFixed(1)} м</strong>
          <span>
            {hoverInfo.lat.toFixed(6)}, {hoverInfo.lon.toFixed(6)}
          </span>
        </div>
      ) : null}
    </main>
  );
}

function describe(err: unknown) {
  return err instanceof Error ? err.message : String(err);
}

function getWindowViewportSize(): ViewportSize {
  return {
    width: Math.max(1, window.innerWidth),
    height: Math.max(1, window.innerHeight),
  };
}

function countChunks(manifest: TerrainManifest) {
  if (manifest.format === "satellite-point-cloud-v1") {
    return manifest.lods?.[0]?.chunks.length ?? manifest.chunks?.length ?? 0;
  }

  return (
    manifest.lods?.[0]?.chunks.length ?? manifest.chunks?.length ?? 0
  );
}

function getManifestKind(manifest: TerrainManifest) {
  return manifest.format === "satellite-point-cloud-v1" ? "point cloud" : "mesh";
}

function getActiveChunks(
  manifest: TerrainManifest,
  viewState: MapViewState,
): TerrainChunk[] {
  if (manifest.format === "satellite-point-cloud-v1") {
    return getActivePointCloudLod(manifest, viewState)?.chunks ?? manifest.chunks ?? [];
  }

  const lod = getActiveLod(manifest, viewState);

  return lod?.chunks ?? manifest.chunks ?? [];
}

function getActiveLod(
  manifest: TerrainManifest,
  viewState: MapViewState,
): MeshLod | null {
  if (manifest.format !== "terrain-mesh-v1") {
    return null;
  }

  if (!manifest.lods?.length) {
    return null;
  }

  const target = getTargetResolutionMeters(viewState.zoom);

  return [...manifest.lods].sort(
    (a, b) =>
      Math.abs(a.resolutionMeters - target) -
      Math.abs(b.resolutionMeters - target),
  )[0];
}

function getActivePointCloudLod(
  manifest: PointCloudManifest,
  viewState: MapViewState,
): PointCloudLod | null {
  if (!manifest.lods?.length) {
    return null;
  }

  const target = getTargetPointCloudResolutionMeters(viewState.zoom);

  return [...manifest.lods].sort(
    (a, b) =>
      Math.abs(a.resolutionMeters - target) -
      Math.abs(b.resolutionMeters - target),
  )[0];
}

function getActiveLodLabel(
  manifest: TerrainManifest,
  viewState: MapViewState,
) {
  if (manifest.format === "satellite-point-cloud-v1") {
    const lod = getActivePointCloudLod(manifest, viewState);

    return lod ? `${lod.resolutionMeters.toFixed(2)}m` : "base";
  }

  const lod = getActiveLod(manifest, viewState);

  return lod ? `${lod.resolutionMeters}m` : "base";
}

function getTargetPointCloudResolutionMeters(zoom: number) {
  if (zoom >= 20) return 0.15;
  if (zoom >= 19) return 0.3;
  if (zoom >= 18) return 0.6;
  if (zoom >= 17) return 1.2;

  return 2.4;
}

function getTargetResolutionMeters(zoom: number) {
  if (zoom >= 14) return 1;
  if (zoom >= 13) return 2;
  if (zoom >= 12) return 4;
  if (zoom >= 11) return 8;
  if (zoom >= 10) return 16;
  if (zoom >= 9) return 32;

  return 64;
}

function chunkDistance(chunk: TerrainChunk, viewState: MapViewState) {
  const cx = (chunk.bounds.west + chunk.bounds.east) / 2;
  const cy = (chunk.bounds.south + chunk.bounds.north) / 2;
  const dx = cx - viewState.longitude;
  const dy = cy - viewState.latitude;

  return dx * dx + dy * dy;
}

function getViewportBounds(
  viewState: MapViewState,
  viewportSize: ViewportSize,
): Bounds {
  const viewport = new WebMercatorViewport({
    longitude: viewState.longitude,
    latitude: viewState.latitude,
    zoom: viewState.zoom,
    pitch: viewState.pitch ?? 0,
    bearing: viewState.bearing ?? 0,
    width: viewportSize.width,
    height: viewportSize.height,
  });
  const [west, south, east, north] = viewport.getBounds();

  return { west, south, east, north };
}

function boundsIntersect(a: Bounds, b: Bounds) {
  return (
    a.west <= b.east &&
    a.east >= b.west &&
    a.south <= b.north &&
    a.north >= b.south
  );
}

function retainLoadedChunks(
  loaded: Record<string, LoadedChunk>,
  visibleChunks: TerrainChunk[],
) {
  const visibleIds = new Set(visibleChunks.map((chunk) => chunk.id));
  const next: Record<string, LoadedChunk> = {};
  let changed = false;

  for (const [id, chunk] of Object.entries(loaded)) {
    if (visibleIds.has(id)) {
      next[id] = chunk;
    } else {
      changed = true;
    }
  }

  return changed ? next : loaded;
}

function getBoundsZoom(bounds: Bounds) {
  const span = Math.max(bounds.east - bounds.west, bounds.north - bounds.south);

  if (span > 10) return 5.4;
  if (span > 2) return 7.5;

  return 11;
}

function isMeshChunk(chunk: TerrainChunk): chunk is MeshChunk {
  return "indices" in chunk.buffers;
}

function isLoadedMesh(chunk: LoadedChunk): chunk is LoadedMesh {
  return "mesh" in chunk;
}

async function loadTerrainChunk(chunk: TerrainChunk): Promise<LoadedChunk> {
  return isMeshChunk(chunk) ? loadMeshChunk(chunk) : loadPointCloudChunk(chunk);
}

async function loadMeshChunk(chunk: MeshChunk): Promise<LoadedMesh> {
  const [positions, indices, normals, colors] = await Promise.all([
    fetchBuffer(chunk.buffers.positions.url),
    fetchBuffer(chunk.buffers.indices.url),
    fetchBuffer(chunk.buffers.normals.url),
    fetchBuffer(chunk.buffers.colors.url),
  ]);

  const positionsView = new Float32Array(positions);

  return {
    ...chunk,
    positionsView,
    mesh: {
      attributes: {
        POSITION: { value: positionsView, size: 3 },
        NORMAL: { value: new Float32Array(normals), size: 3 },
        // normalized:true tells the GPU these Uint8 values are 0..255
        // representing 0..1, so the shader sees proper float colors.
        COLOR_0: { value: new Uint8Array(colors), size: 4, normalized: true },
      },
      indices: { value: new Uint32Array(indices), size: 1 },
    },
  };
}

async function loadPointCloudChunk(
  chunk: PointCloudChunk,
): Promise<LoadedPointCloud> {
  const [positions, colors, elevations] = await Promise.all([
    fetchBuffer(chunk.buffers.positions.url),
    fetchBuffer(chunk.buffers.colors.url),
    fetchBuffer(chunk.buffers.elevations.url),
  ]);

  return {
    ...chunk,
    positionsView: new Float32Array(positions),
    colorsView: new Uint8Array(colors),
    elevationsView: new Float32Array(elevations),
  };
}

function describeLoadedChunk(chunk: LoadedChunk) {
  return isLoadedMesh(chunk)
    ? `${chunk.triangleCount.toLocaleString()} tris`
    : `${chunk.pointCount.toLocaleString()} points`;
}

// Sample the mesh's per-vertex Z at (lon, lat) by finding the nearest
// vertex in mesh-local meters. Cheap and good enough for a tooltip;
// the alternative is barycentric interpolation inside the picked
// triangle, which deck.gl doesn't expose for SimpleMeshLayer.
function sampleMeshElevation(
  mesh: LoadedMesh,
  lon: number,
  lat: number,
  exaggeration: number,
): number {
  const [originLon, originLat] = mesh.coordinateOrigin;
  const metersPerLon = 111320 * Math.cos((originLat * Math.PI) / 180);
  const targetX = (lon - originLon) * metersPerLon;
  const targetY = (lat - originLat) * 110540;
  const positions = mesh.positionsView;
  let bestDist = Number.POSITIVE_INFINITY;
  let bestZ = 0;
  for (let i = 0; i < positions.length; i += 3) {
    const dx = positions[i] - targetX;
    const dy = positions[i + 1] - targetY;
    const dist = dx * dx + dy * dy;
    if (dist < bestDist) {
      bestDist = dist;
      bestZ = positions[i + 2];
    }
  }
  // positionsView stores z = elev * exaggeration, so undo for display.
  return exaggeration > 0 ? bestZ / exaggeration : bestZ;
}

function samplePointCloudElevation(
  chunk: LoadedChunk | undefined,
  pointIndex: number | undefined,
) {
  if (!chunk || isLoadedMesh(chunk) || pointIndex === undefined || pointIndex < 0) {
    return 0;
  }

  return chunk.elevationsView[pointIndex] ?? 0;
}

async function fetchBuffer(url: string) {
  const response = await fetch(url);

  if (!response.ok) {
    throw new Error(`${url}: HTTP ${response.status}`);
  }

  return response.arrayBuffer();
}

export default App;
