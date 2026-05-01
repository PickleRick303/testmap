# Ganymede `.lyr` File Format

## Overview

A `.lyr` file is a **raw binary raster layer** used by the Ganymede map engine. It contains a flat, row-major 2-D array of identically-typed scalar values (typically `float32`, sometimes `uint8`) with no header, no metadata and no compression. All metadata (dimensions, type, provenance) lives in the companion `map.json` manifest.

---

## Binary Layout

```
┌─────────────────────────────────────────────────────────────────┐
│  pixel[0,0]  │  pixel[0,1]  │ … │  pixel[0, W-1]               │  row 0
├─────────────────────────────────────────────────────────────────┤
│  pixel[1,0]  │  pixel[1,1]  │ … │  pixel[1, W-1]               │  row 1
├─────────────────────────────────────────────────────────────────┤
│  …                                                              │
├─────────────────────────────────────────────────────────────────┤
│  pixel[H-1,0] │ … │  pixel[H-1, W-1]                           │  row H-1
└─────────────────────────────────────────────────────────────────┘

Total file size = W × H × sizeof(element_type)  bytes
```

- **Row-major** (C order): column index is the fast-moving index.
- **No padding** between rows or at end of file.
- **No file header** of any kind.
- `W` and `H` are declared in `map.json` as `layer.Width` and `layer.Height` (`ushort`, max 65 535).
- `layer.Size` (bytes) equals the total file size and is also declared in `map.json`.

### Element types by `LayerType`

| `LayerType`      | Element type | Bytes/px | Unit / notes |
|------------------|-------------|----------|--------------|
| `Elevation`      | `float32`   | 4        | Metres above WGS-84 ellipsoid |
| `Geoid`          | `float32`   | 4        | Geoid undulation in metres |
| `Depth`          | `float32`   | 4        | Object depth / height above terrain in metres |
| `HeightMap`      | `float32`   | 4        | Combined elevation + depth |
| `Temperature`    | `float32`   | 4        | °C or K |
| `Pressure`       | `float32`   | 4        | hPa |
| `GravityAnomaly` | `float32`   | 4        | mGal |
| `MagneticField`  | `float32`   | 4        | nT |
| `Wind`           | `float32`   | 4        | Direction + speed (encoding TBD per zone) |
| `Humidity`       | `uint8`     | 1        | Relative humidity 0–100 % |
| `CloudCoverage`  | `uint8`     | 1        | Cloud cover 0–100 % |
| `SatelliteImage` | `uint8×3`   | 3        | Raw BGR triplet (OpenCV convention, no alpha) |

> **Rule of thumb:** every layer whose name does not contain "Depth" and that is rendered as a grayscale F32 layer in the viewer is treated as elevation-family data (`LayerRenderer.IsF32GrayscaleLayer`).

---

## Reading a `.lyr` file

### Offset formula

```
byte_offset(col, row) = (row × Width + col) × sizeof(T)
```

### Low-level unsafe read (`LayerReader`)

```csharp
// src/Bavovna.Ganymede/IO/LayerReader.cs
public static unsafe T Read<T>(Layer layer, LayerFilePointer lfp, int column, int row)
    where T : struct
{
    int offset = (row * layer.Width + column) * Unsafe.SizeOf<T>();
    return *(T*)(lfp.Pointer + offset);
}
```

`LayerFilePointer` wraps a native (`Marshal.AllocHGlobal`) byte pointer and the total size in bytes. It is obtained from `MapPackage.GetLayerPointer(layer.Id)`, which memory-maps the file on first access and caches the pointer for subsequent reads.

### Loading pipeline inside `MapPackage`

```
MapPackage(mapPath)
  │
  ├─ reads map.json → deserialises Map record (JSON)
  ├─ for each Zone → Tile → Layer:
  │     builds AssetInfo { Zone, Tile, Layer, Path }
  │     path = <mapDir>/<zoneId>/<tileId>/<layerId>.lyr
  │
  └─ GetLayerPointer(layerId)
        └─ LayerFileReference.ReadAll(byte*)
              └─ FileStream (no managed buffer, SequentialScan hint)
                 → raw bytes into native heap
```

### Managed span access

```csharp
LayerFilePointer ptr = mapPackage.GetLayerPointer(layer.Id);
Span<byte>  rawBytes = ptr.AsSpan();                          // whole file
Span<float> floats   = MemoryMarshal.Cast<byte, float>(rawBytes); // F32 layers
```

---

## Package archive layout (`.zip`)

When a map is exported via `MapPackage.ExportMap`, it is packed into a ZIP archive with the following entry structure:

```
<mapId>/
    map.json                              ← Map manifest (JSON)
    <zoneId>/
        <tileId>/
            <layerId>.lyr                 ← raw binary layer data
            <layerId>.lyr
            …
        <tileId>/
            …
    <zoneId>/
        …
```

- **Compression level:** `NoCompression` — raw float data is incompressible; compression would waste CPU with no size benefit.
- `map.json` is the only human-readable entry; all `.lyr` entries are binary blobs.

---

## Manifest — `map.json`

The manifest is the JSON serialisation of the `Map` record:

```
Map
├─ Id          : Guid
└─ Zones[]
    ├─ Id      : Guid
    ├─ LOD     : byte   (0 = best quality, higher = coarser)
    └─ Tiles[]
        ├─ Id         : Guid
        ├─ Perimetr
        │   ├─ NorthWest : Wgs84GeographicLocation  (lat/lon decimal degrees)
        │   ├─ NorthEast : Wgs84GeographicLocation
        │   ├─ SouthEast : Wgs84GeographicLocation
        │   └─ SouthWest : Wgs84GeographicLocation
        └─ Layers[]
            ├─ Id        : Guid          → filename = <Id>.lyr
            ├─ Type      : LayerType
            ├─ Width     : ushort        → pixel columns
            ├─ Height    : ushort        → pixel rows
            ├─ Size      : int           → file size in bytes
            └─ Relevance : DateTime (UTC)
```

`Perimetr` stores the **geographic quad** of each tile so the renderer can map pixel coordinates back to WGS-84 locations via bilinear interpolation. The quad corners do **not** need to be axis-aligned (tiles may be rotated).

---

## Serialisation / Deserialisation (C#)

```csharp
// Serialise Map to JSON bytes
byte[] json = JsonSerializer.SerializeToUtf8Bytes(map);

// Deserialise
Map map = JsonSerializer.Deserialize<Map>(json)!;
```

Standard `System.Text.Json` is used with no custom converters. `ImmutableArray<T>` and `record` types are supported natively from .NET 6+.

---

## Export — `MapExportService` (Flight Plan API)

`POST /api/map/export` triggers `IMapExportService.Export`, which:

1. **Receives** four WGS-84 corners defining the map area, a list of `ZoneParameters` (one per LOD) and `MapLayerOptions`.
2. **Computes** the axis-aligned bounding rectangle from the four input corners; actual tile perimeters use the bilinearly-interpolated sub-quad so skewed quads are supported.
3. **Tiles** the area into a `tilesX × tilesY` grid; grid size is driven by satellite resolution (max ~1 512 px/tile) when satellite is enabled, or by elevation sample count otherwise.
4. **Writes** each layer to a temp `*.lyr` file via `WriteLayer`:
   ```csharp
   File.WriteAllBytes(path, data);   // raw bytes, no header
   layers.Add(new Layer(id, type, width, height, data.Length, DateTime.UtcNow));
   layerFiles[id] = new LayerFileReference(path, data.Length);
   ```
5. **Packs** everything with `MapPackage.ExportMap` into a ZIP (no compression).
6. **Returns** the ZIP bytes to the caller.

### Layer generation per tile

| Layer           | Condition                  | Source                          | Pixel type |
|-----------------|----------------------------|---------------------------------|------------|
| `Elevation`     | `MapLayerOptions.Elevation`| `IElevationService`             | `float32`  |
| `Geoid`         | `MapLayerOptions.Geoid`    | `IGeoidService`                 | `float32`  |
| `SatelliteImage`| `MapLayerOptions.Satellite`| `ISatelliteService` → PNG → BGR | `uint8×3`  |
| `Depth`         | `Satellite && Depth`       | `IDepthMapService` (AI model)   | `float32`  |

The depth layer is computed from a combined satellite image that includes context tiles (left, top, top-left neighbours) to give the AI model boundary context, then the center region is cropped back to tile dimensions.

### Zone ordering constraint

Zones must be ordered **from highest to lowest quality** (LOD 0 first). Each successive zone must have a strictly larger `ElevationSampleSize` and `SatelliteSampleSize` than the previous one.

---

## Coordinate mapping — pixel ↔ WGS-84

Given a pixel at `(col, row)` in a tile of size `W × H`:

```
u = col / W          -- normalised [0,1] in longitude direction
v = row / H          -- normalised [0,1] in latitude direction  (0 = north)

lat = (1-u)(1-v)·NW.lat + u(1-v)·NE.lat + u·v·SE.lat + (1-u)v·SW.lat
lon = (1-u)(1-v)·NW.lon + u(1-v)·NE.lon + u·v·SE.lon + (1-u)v·SW.lon
```

The inverse (WGS-84 → pixel) is performed via inverse bilinear interpolation in the MapViewer (`InverseBilinear`).

---

## On-disk directory layout (unpacked)

When a map is used at runtime (not via ZIP) it must be unpacked with the following structure:

```
<any directory>/
    map.json
    <zoneId>/
        <tileId>/
            <layerId>.lyr
```

`MapPackage` resolves each layer path as:

```csharp
Path.Combine(mapDir, zone.Id.ToString(), tile.Id.ToString(), $"{layer.Id}.lyr")
```

All GUIDs use the default `ToString()` format (lower-case, hyphens: `xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`).
