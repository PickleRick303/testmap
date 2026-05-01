# testmap — 3D рельєф з Ganymede `.lyr`

## Мета проєкту

Браузерний 3D-візуалізатор **рельєфу місцевості** з власного формату **Ganymede `.lyr`** (regular grid float32 elevations).

Ключове слово — **рельєф (terrain surface)**. Користувач має бачити пагорби, схили, долини як суцільну затінену поверхню, а не як набір точок чи плоский heatmap.

## Стек

- **Vite + React 19 + TypeScript** — SPA в `src/`
- **MapLibre GL JS** через `react-map-gl/maplibre` як basemap і потенційний рендерер terrain
- **deck.gl 9** доступний як overlay (зараз на нього пов'язаний рендер)
- **Node-скрипт** `scripts/seed-map.mjs` — парсить `.lyr` напряму, **без Python/GDAL**

## Поточна реалізація — **підхід 3: deck.gl `SimpleMeshLayer`**

`App.tsx` рендерить **триангульований mesh per tile per LOD** (`@deck.gl/mesh-layers`). Це справжня поверхня з hillshade-затіненням через `LightingEffect` (ambient + sun + fill). PointCloudLayer повністю прибраний.

Конкретика:
- `seed-map.mjs` для кожного `.lyr`-тайла на кожному LOD-рівні агрегує grid → emit-ить mesh: `positions.bin` (Float32, 3 × meters_from_origin), `indices.bin` (Uint32, 3 × triangle), `normals.bin` (Float32, 3, unit vectors), `colors.bin` (Uint8, 4, hypsometric tint baked from elevation).
- Кожен chunk має свій `coordinateOrigin: [lon, lat, 0]` (centroid of `Perimetr`). У браузері — `coordinateSystem: COORDINATE_SYSTEM.METER_OFFSETS`.
- Skewed quads працюють з коробки — `bilinearLocation()` дає правильний lon/lat для кожної вершини в `Perimetr`-просторі, далі це конвертується в meters from origin (equirectangular: `metersPerLon = 111320·cos(lat)`, `metersPerLat = 110540`).
- Нормалі рахуються face-by-face як `(v1−v0) × (v2−v0)` і акумулюються per-vertex, потім нормалізуються — vertex normals для гладкого hillshade.
- Hover віддає `info.coordinate[2]` як висоту (мається на увазі pick на 3D-меш).

Альтернативи (на майбутнє, якщо знадобляться):
- **MapLibre native `raster-dem` + `setTerrain`** — потребує генерації terrain-RGB XYZ-піраміди з `.lyr` (зараз не реалізовано; найбільший біль — warp скошених `Perimetr`-тайлів у axis-aligned XYZ-сітку Web Mercator).
- **deck.gl `TerrainLayer`** — теж їсть terrain-RGB tiles.
- **Hillshade-only 2D** — якщо 3D відмовитись.

Якщо колись потрібно повернути point cloud для дебагу — це окрема гілка, основна реалізація — mesh.

## Можливі підходи до рендеру рельєфу (в порядку «найбільш maplibre-native»)

### 1. MapLibre native terrain (`raster-dem` + `setTerrain`)
- Потрібні **terrain-RGB PNG tiles** (Mapbox `mapbox` або `terrarium` encoding).
- Вписується нативно: `map.setTerrain({source, exaggeration})`, hillshade через `hillshade` layer.
- Мінус: треба генерувати XYZ-піраміду з `.lyr` — або в Node (`pngjs` уже стоїть), або через GDAL.

### 2. deck.gl `TerrainLayer`
- Теж їсть terrain-RGB tiles, але рендерить мешем з власної камери.
- Дає більше контролю над матеріалом/шейдерами, але дублює те, що MapLibre робить нативно.

### 3. Власний mesh з `.lyr` напряму (`SimpleMeshLayer` / Three.js / custom Layer)
- Тріангуляція grid → `(W-1)*(H-1)*2` трикутників на тайл.
- Оптимально для невеликих/середніх покриттів і коли є skewed quads (`Perimetr`).
- Треба самому робити LOD (наприклад, GPU subdivision або заздалегідь decimated meshes).

### 4. Hillshade-only (2D)
- Якщо 3D не критичний — можна перетворити `.lyr` у hillshade PNG tiles і показати плоско поверх basemap.
- Найдешевше, але без 3D.

> Перш ніж писати код, обери підхід — це впливає на формат вихідних файлів у `public/terrain/`.

## Формат `.lyr` (резюме)

Повна специфікація — у `lyr-format.md`. Коротко:

- Сирий бінарний row-major масив, без заголовка, без padding.
- Розмір файлу = `Width × Height × sizeof(T)`.
- `Elevation` шар → `float32` LE, метри над WGS-84.
- `SatelliteImage` → `uint8 × 3`, BGR (OpenCV), без альфи.
- Усі метадані — у супутньому `map.json`.
- Offset: `byte_offset(col, row) = (row × Width + col) × sizeof(T)`.

## Реальна структура `map.json` (важливо!)

Поля — **PascalCase**, координати загорнуті, LOD — об'єкт. Те, що скрипт реально парсить:

```jsonc
{
  "Id": "<guid>",
  "Zones": [{
    "Id": "<guid>",
    "LOD": { "Value": 0 },                  // НЕ просто число
    "Tiles": [{
      "Id": "<guid>",
      "Perimetr": {
        "NorthWest": {
          "Latitude":  { "DecimalDegrees": 50.30 },   // вкладений об'єкт
          "Longitude": { "DecimalDegrees": 29.19 }
        },
        "NorthEast": { ... }, "SouthEast": { ... }, "SouthWest": { ... }
      },
      "Layers": [{
        "Id": "<guid>",                     // → ім'я файлу <Id>.lyr
        "Type": 2,                          // ЧИСЛО, не рядок: 2 = Elevation
        "Width": 4096,
        "Height": 4096,
        "Size": 67108864
      }]
    }]
  }]
}
```

> Якщо приходить інший дамп з рядковими типами або плоскими `Lat/Lon` — `seed-map.mjs` упаде. Шукай `point()` і доступ до `LOD` у скрипті — там одне місце для адаптації.

`LayerType` числові коди (з `lyr-format.md`): `Elevation=2` — це default (`MAP_LAYER_TYPE=2`).

## Координатний маппінг (skewed quads)

Тайли можуть бути **не axis-aligned** — `Perimetr` це загальний чотирикутник. Простий `geotransform` тут не працює; будь-який рендерер (PointCloud, mesh, terrain-RGB генератор) повинен використовувати білінійну інтерполяцію:

```
lat = (1−u)(1−v)·NW.lat + u(1−v)·NE.lat + uv·SE.lat + (1−u)v·SW.lat
lon = (1−u)(1−v)·NW.lon + u(1−v)·NE.lon + uv·SE.lon + (1−u)v·SW.lon
```

де `u = col/W`, `v = row/H` (v=0 = північ). У `seed-map.mjs` це функція `bilinearLocation()`.

> Це робить генерацію axis-aligned terrain-RGB tiles нетривіальною — потрібен warp/reproject (можна руками через білінійну вибірку у Node).

## Pipeline (нинішній)

```
<mapDir>/map.json + <zoneId>/<tileId>/<layerId>.lyr
        │
        ▼  scripts/seed-map.mjs (Node, без GDAL)
        │
public/terrain/
        ├── points.json                              ← манифест для фронту
        └── lods/lod-N/chunks/<chunkId>/
                ├── positions.bin   (Float32, lon/lat/z)
                ├── colors.bin      (Uint8,   RGBA)
                └── elevations.bin  (Float32, метри)
        │
        ▼  fetch у браузері
        │
src/App.tsx → deck.gl PointCloudLayer (← саме це треба міняти на surface-рендер)
```

## NPM-скрипти

- `npm run dev` — Vite dev server.
- `npm run build` — `tsc -b && vite build`.
- `npm run lint`.
- `npm run seed:map` — згенерувати дані з локальної папки `.lyr` (LOD 0, layerType 2).
- `npm run seed:ukraine` — синтетичний Ukraine cover (~500M точок) для stress-тесту.

### Параметри `seed:map` (CLI або env)

| CLI flag | env | default | сенс |
|---|---|---|---|
| `--mapDir=<path>` (або позиційний) | `MAP_DIR` | `DEFAULT_MAP_DIR` у скрипті | де лежать `map.json` + `<zoneId>/<tileId>/*.lyr` |
| `--outDir=<path>` | — | `public/terrain` | куди писати дані |
| `--lod=N` | `MAP_LOD` | `0` | який зон-LOD брати з `map.json` |
| `--layerType=N` | `MAP_LAYER_TYPE` | `2` (Elevation) | який шар тайлу читати |
| `--coverage=ukraine` | `MAP_COVERAGE` | `local` | перейти на синтетичний Ukraine |
| `--localLods=64,32,16,8,4,2,1` | `MAP_LOCAL_LODS` | те саме | агрегації для LOD-піраміди (м/піксель) |
| `--points=N` | `MAP_POINT_COUNT` | `5_000_000` | для `coverage=ukraine` |
| `--chunkColumns/Rows=N` | `MAP_CHUNK_COLUMNS/ROWS` | `32 / 16` | для `coverage=ukraine` |
| `--exaggeration=N` | `MAP_ELEVATION_EXAGGERATION` | `220` | для `coverage=ukraine` |

> `DEFAULT_MAP_DIR` у `seed-map.mjs` — захардкожений Windows-шлях. Винеси в `.env` або передавай `--mapDir=...`.

## Файли проєкту

```
src/
  main.tsx          ← React root
  App.tsx           ← вся логіка: fetch → LOD → chunks → PointCloudLayer + DeckGL + MapLibre
                     (← основний кандидат на рефакторинг під surface-рендер)
  App.css, index.css

scripts/
  seed-map.mjs      ← Node ESM. Без зовнішніх deps окрім pngjs (вже в package.json)

public/
  favicon.svg, icons.svg
  terrain/          ← згенеровані дані (формат залежить від обраного рендера)

lyr-format.md       ← повна специфікація формату
.env.example        ← підказка про seed:map
package.json        ← Vite 8, React 19, deck.gl 9, maplibre-gl 5, pngjs 7
```

## Важливі нюанси

1. **Без Python/GDAL у runtime**. Хочемо тримати все на Node + браузер. Якщо для terrain-RGB генерації знадобиться warp скошених тайлів — або реалізувати білінійну вибірку руками (`pngjs` уже є), або як крайній варіант — окремий offline-крок через GDAL (але не як частина основного пайплайна).
2. **Великі map'и (600 МБ+)**. Скрипт читає весь `.lyr` у пам'ять (`readFile`). Для великих тайлів — переходити на `createReadStream` + ручний offset або на mmap (`fs.openSync` + `Buffer.alloc` + `read` чанками).
3. **`scanFloat32Range` повільний** — читає по 4 байти. Якщо боттлнечить — `new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength/4)` і прохід циклом.
4. **Skewed quads** — найбільший головний біль для terrain-RGB підходу. Mesh-підхід сприймає це безкоштовно (тріангулюється у `Perimetr`-просторі).
5. **`pngjs` уже встановлено** — для генерації terrain-RGB tiles нічого додатково не треба.

## Типові задачі і де чіпати

| Задача | Файли |
|---|---|
| **Перейти на справжній terrain-рендер** | вибрати підхід зі списку вище → новий gen-скрипт або модифікація `seed-map.mjs` → новий рендер у `App.tsx` (заміна `PointCloudLayer` на `setTerrain` / `TerrainLayer` / `SimpleMeshLayer`) |
| Додати hillshade | якщо MapLibre native — `addLayer({type:'hillshade'})`; якщо власний mesh — обчислити нормалі і дати directional light |
| Додати satellite текстуру | декодувати `uint8×3 BGR` з `.lyr` (LayerType=…) → PNG tiles → `raster` source у MapLibre, drape на terrain |
| Підмінити basemap | `App.tsx` → константа `MAP_STYLE` |
| Стартова камера | `App.tsx` → `INITIAL_VIEW_STATE` (`pitch: 60` уже стоїть) |
| Підтримка нових `.lyr` шарів (Geoid, Depth, Temperature) | `seed-map.mjs` — нова гілка по `layer.Type` |

## Що зробити при онбордингу нової `.lyr`-папки

1. Перевір, що `map.json` має `Zones[].LOD.Value` (об'єкт), `Layers[].Type` як **число**, координати з `Latitude.DecimalDegrees`. Якщо ні — або зміни дамп, або правки в `point()`/доступі до `LOD` у `seed-map.mjs`.
2. Глянь LOD: за замовчуванням береться `targetLod=0`. Перевір, що така зона є.
3. Запусти на одному тайлі (тимчасово закоментуй цикл) — переконайся, що diapason висот адекватний (`min..max` в логах).
4. Запусти повне `npm run seed:map -- --mapDir=<path>` → відкрий `npm run dev`.
5. Якщо тайли скошені і виглядає криво — bilinear уже є в скрипті, але переконайся, що ти не плутаєш `u/v` (v=0 = NW row).

## Чого тут немає (свідомо)

- Серверного API — все статичне з `public/`.
- Реактивної довантажки tile-on-demand з диску (тільки prefetch під час `seed:map`).
- Web Workers для розпаковки буферів — `App.tsx` декодить у main thread.
- Залежності від Python/GDAL у runtime — все має крутитися Node-only.

Якщо щось із цього стане потрібно — це окремий refactor.
