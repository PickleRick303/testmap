import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { fromFile } from 'geotiff'
import { PNG } from 'pngjs'

const DEFAULT_MAP_DIR =
  'C:\\Users\\vladi\\Downloads\\Telegram Desktop\\39e34c0a-5d5f-49a2-b24f-0cc24d3a2303'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(__dirname, '..')

const args = parseArgs(process.argv.slice(2))
const coverage = args.coverage ?? process.env.MAP_COVERAGE ?? 'local'
const sourceDir = path.resolve(
  args.mapDir ??
    process.env.MAP_DIR ??
    (coverage === 'elevation-test'
      ? path.join(projectRoot, 'elevation_test')
      : DEFAULT_MAP_DIR),
)
const outDir = path.resolve(args.outDir ?? path.join(projectRoot, 'public', 'terrain'))
const targetLod = Number(args.lod ?? process.env.MAP_LOD ?? 0)
const layerType = Number(args.layerType ?? process.env.MAP_LAYER_TYPE ?? 2)
const elevationExaggeration = Number(
  args.exaggeration ?? process.env.MAP_ELEVATION_EXAGGERATION ??
    // For local Ganymede tiles we ship 28 km wide × ~50 m of relief →
    // 0.18 % of horizontal extent. At pitch 60° that's invisible.
    // 5x is a sweet spot — relief readable, slopes still believable.
    coverage === 'ukraine' ? 220 : coverage === 'elevation-test' ? 100 : 5,
)
const targetVertexBudget = Number(
  args.points ?? process.env.MAP_POINT_COUNT ?? 5_000_000,
)
const chunkColumns = Number(args.chunkColumns ?? process.env.MAP_CHUNK_COLUMNS ?? 16)
const chunkRows = Number(args.chunkRows ?? process.env.MAP_CHUNK_ROWS ?? 8)
const sampleStep = Number(
  args.sampleStep ??
    process.env.MAP_SAMPLE_STEP ??
    1,
)
const elevationTestLodSteps = String(
  args.elevationTestLods ?? process.env.MAP_ELEVATION_TEST_LODS ?? '16,8,4,2,1',
)
  .split(',')
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isFinite(value) && value >= 1)
const localAggregationSizes = String(
  args.localLods ?? process.env.MAP_LOCAL_LODS ?? '32,8,2',
)
  .split(',')
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isFinite(value) && value >= 1)

const METERS_PER_DEG_LAT = 110540

if (coverage === 'ukraine') {
  await generateUkraineCoverage()
  process.exit(0)
}

if (coverage === 'elevation-test') {
  await generateElevationTestCoverage()
  process.exit(0)
}

await generateLocalCoverage()

async function generateLocalCoverage() {
  if (!existsSync(path.join(sourceDir, 'map.json'))) {
    throw new Error(`map.json not found in ${sourceDir}`)
  }

  const manifest = JSON.parse(await readFile(path.join(sourceDir, 'map.json'), 'utf8'))
  const zone = manifest.Zones.find((item) => Number(item.LOD?.Value) === targetLod)
  if (!zone) {
    throw new Error(`LOD ${targetLod} not found in map ${manifest.Id}`)
  }

  const tileSources = []
  const bounds = makeEmptyBounds()
  let minElevation = Number.POSITIVE_INFINITY
  let maxElevation = Number.NEGATIVE_INFINITY

  for (const tile of zone.Tiles) {
    const layer = tile.Layers.find((item) => Number(item.Type) === layerType)
    if (!layer) {
      console.warn(`Skipping tile ${tile.Id}: layer type ${layerType} not found`)
      continue
    }
    const layerPath = path.join(sourceDir, zone.Id, tile.Id, `${layer.Id}.lyr`)
    if (!existsSync(layerPath)) {
      console.warn(`Skipping tile ${tile.Id}: ${layerPath} not found`)
      continue
    }
    assertFloat32Layer(layer)

    const raw = await readFile(layerPath)
    const range = scanFloat32Range(raw)
    const tileBounds = getTileBounds(tile)

    minElevation = Math.min(minElevation, range.min)
    maxElevation = Math.max(maxElevation, range.max)
    expandBounds(bounds, tileBounds)
    tileSources.push({ tile, layer, raw, tileBounds, tileElevation: range })
  }

  if (tileSources.length === 0) {
    throw new Error('No local .lyr layers were found')
  }

  await rm(outDir, { recursive: true, force: true })
  await mkdir(outDir, { recursive: true })

  const lodMetadata = []

  for (let lodLevel = 0; lodLevel < localAggregationSizes.length; lodLevel += 1) {
    const aggregationSize = localAggregationSizes[lodLevel]
    const chunksDir = path.join(outDir, 'lods', `lod-${lodLevel}`, 'chunks')
    await mkdir(chunksDir, { recursive: true })

    const chunks = []
    let lodVertexCount = 0
    let lodTriangleCount = 0

    for (const source of tileSources) {
      const chunk = await writeLocalTileMeshChunk({
        ...source,
        chunksDir,
        lodLevel,
        aggregationSize,
        elevationExaggeration,
      })
      chunks.push(chunk)
      lodVertexCount += chunk.vertexCount
      lodTriangleCount += chunk.triangleCount
      console.log(
        `lod ${lodLevel} (${aggregationSize}m): tile ${source.tile.Id}: ` +
          `${chunk.vertexCount.toLocaleString()} verts, ${chunk.triangleCount.toLocaleString()} tris`,
      )
    }

    lodMetadata.push({
      level: lodLevel,
      aggregationSize,
      resolutionMeters: aggregationSize,
      vertexCount: lodVertexCount,
      triangleCount: lodTriangleCount,
      chunks,
    })
  }

  const manifestOut = {
    format: 'terrain-mesh-v1',
    source: {
      coverage: 'local',
      mapId: manifest.Id,
      zoneId: zone.Id,
      lod: targetLod,
      layerType,
      tileCount: tileSources.length,
      vertexModel: 'triangulated grid mesh per tile per LOD',
    },
    display: {
      elevationExaggeration,
    },
    bounds,
    elevation: { min: minElevation, max: maxElevation },
    lods: lodMetadata,
  }

  await writeFile(
    path.join(outDir, 'points.json'),
    `${JSON.stringify(manifestOut, null, 2)}\n`,
  )

  console.log(`\nGenerated terrain mesh: ${tileSources.length} tiles`)
  console.log(
    `LODs: ${lodMetadata
      .map(
        (lod) =>
          `${lod.aggregationSize}m=${lod.vertexCount.toLocaleString()}v/${lod.triangleCount.toLocaleString()}t`,
      )
      .join(', ')}`,
  )
  console.log(
    `Elevation: ${minElevation.toFixed(2)}..${maxElevation.toFixed(2)} m (exaggeration x${elevationExaggeration})`,
  )
  console.log(`Wrote ${path.join(outDir, 'points.json')}`)
}

async function generateUkraineCoverage() {
  const ukraineBounds = {
    west: 22.0,
    south: 44.0,
    east: 40.3,
    north: 52.4,
  }
  const verticesPerCell = Math.max(
    8,
    Math.floor(Math.sqrt(targetVertexBudget / (chunkColumns * chunkRows))),
  )
  const cellCols = verticesPerCell
  const cellRows = verticesPerCell

  await rm(outDir, { recursive: true, force: true })
  const chunksDir = path.join(outDir, 'chunks')
  await mkdir(chunksDir, { recursive: true })

  const chunks = []
  let minElevation = Number.POSITIVE_INFINITY
  let maxElevation = Number.NEGATIVE_INFINITY
  let totalVerts = 0
  let totalTris = 0

  for (let chunkY = 0; chunkY < chunkRows; chunkY += 1) {
    const south =
      ukraineBounds.north -
      ((chunkY + 1) / chunkRows) * (ukraineBounds.north - ukraineBounds.south)
    const north =
      ukraineBounds.north -
      (chunkY / chunkRows) * (ukraineBounds.north - ukraineBounds.south)
    for (let chunkX = 0; chunkX < chunkColumns; chunkX += 1) {
      const west =
        ukraineBounds.west +
        (chunkX / chunkColumns) * (ukraineBounds.east - ukraineBounds.west)
      const east =
        ukraineBounds.west +
        ((chunkX + 1) / chunkColumns) * (ukraineBounds.east - ukraineBounds.west)

      const chunk = await writeUkraineMeshChunk({
        chunkId: `${chunkY}-${chunkX}`,
        chunksDir,
        bounds: { west, south, east, north },
        cellCols,
        cellRows,
        elevationExaggeration,
      })

      minElevation = Math.min(minElevation, chunk.elevation.min)
      maxElevation = Math.max(maxElevation, chunk.elevation.max)
      totalVerts += chunk.vertexCount
      totalTris += chunk.triangleCount
      chunks.push(chunk)
      console.log(
        `chunk ${chunk.id}: ${chunk.vertexCount.toLocaleString()} verts, ` +
          `${chunk.triangleCount.toLocaleString()} tris`,
      )
    }
  }

  const manifest = {
    format: 'terrain-mesh-v1',
    source: {
      coverage: 'ukraine',
      generated: 'synthetic',
      requestedVertices: targetVertexBudget,
      vertexCount: totalVerts,
      triangleCount: totalTris,
      chunkColumns,
      chunkRows,
    },
    display: { elevationExaggeration },
    bounds: ukraineBounds,
    elevation: { min: minElevation, max: maxElevation },
    chunks,
  }

  await writeFile(
    path.join(outDir, 'points.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
  )

  console.log(
    `\nGenerated synthetic Ukraine mesh: ${totalVerts.toLocaleString()} verts, ${totalTris.toLocaleString()} tris`,
  )
  console.log(`Chunks: ${chunkColumns} x ${chunkRows}`)
  console.log(
    `Elevation: ${minElevation.toFixed(2)}..${maxElevation.toFixed(2)} m (exaggeration x${elevationExaggeration})`,
  )
  console.log(`Wrote ${path.join(outDir, 'points.json')}`)
}

async function generateElevationTestCoverage() {
  const metadataPath = path.join(sourceDir, 'metadata.json')
  if (!existsSync(metadataPath)) {
    throw new Error(`metadata.json not found in ${sourceDir}`)
  }

  const metadata = JSON.parse(await readFile(metadataPath, 'utf8'))
  const elevationFile = metadata.depthData?.geoTiffFile ?? 'depth_map.tif'
  const satelliteFile = firstExistingPath(
    [
      metadata.satelliteImagery?.pngFile,
      'satellite_map.png',
      'satelite_map.png',
    ].filter(Boolean),
    sourceDir,
  )
  if (!satelliteFile) {
    throw new Error(`satellite_map.png not found in ${sourceDir}`)
  }

  const elevationPath = path.join(sourceDir, elevationFile)
  if (!existsSync(elevationPath)) {
    throw new Error(`${elevationFile} not found in ${sourceDir}`)
  }

  const tiff = await fromFile(elevationPath)
  const image = await tiff.getImage()
  const width = image.getWidth()
  const height = image.getHeight()
  const raster = await image.readRasters({ interleave: true, samples: [0] })
  const elevations = toFloat32Raster(raster, width * height)
  const satellite = PNG.sync.read(await readFile(satelliteFile))
  const corners = getMetadataCorners(metadata)
  const bounds = getCornersBounds(corners)
  const elevationRange = scanFloat32Values(elevations)
  const sourceResolutionMeters =
    metadata.gridDimensions?.widthMeters && width
      ? metadata.gridDimensions.widthMeters / width
      : metadata.gridDimensions?.actualResolutionMeters ??
        metadata.gridDimensions?.resolutionMeters ??
        1

  await rm(outDir, { recursive: true, force: true })
  const rasterChunkColumns = Math.min(chunkColumns, width)
  const rasterChunkRows = Math.min(chunkRows, height)
  const lodSteps = [...new Set(elevationTestLodSteps.concat(sampleStep))]
    .sort((a, b) => b - a)
  const lods = []

  for (let lodLevel = 0; lodLevel < lodSteps.length; lodLevel += 1) {
    const lodSampleStep = lodSteps[lodLevel]
    const chunksDir = path.join(outDir, 'lods', `lod-${lodLevel}`, 'chunks')
    await mkdir(chunksDir, { recursive: true })

    const chunks = []
    let lodPointCount = 0

    for (let chunkY = 0; chunkY < rasterChunkRows; chunkY += 1) {
      const startRow = Math.floor((chunkY / rasterChunkRows) * height)
      const endRow = Math.floor(((chunkY + 1) / rasterChunkRows) * height)
      for (let chunkX = 0; chunkX < rasterChunkColumns; chunkX += 1) {
        const startCol = Math.floor((chunkX / rasterChunkColumns) * width)
        const endCol = Math.floor(((chunkX + 1) / rasterChunkColumns) * width)
        const chunk = await writeElevationPointChunk({
          chunkId: `lod-${lodLevel}-${chunkY}-${chunkX}`,
          chunksDir,
          baseUrlPrefix: `/terrain/lods/lod-${lodLevel}/chunks`,
          elevations,
          width,
          height,
          startCol,
          endCol,
          startRow,
          endRow,
          sampleStep: lodSampleStep,
          satellite,
          corners,
          elevationBase: elevationRange.min,
          elevationExaggeration,
          lodLevel,
        })

        chunks.push(chunk)
        lodPointCount += chunk.pointCount
      }
    }

    lods.push({
      level: lodLevel,
      sampleStep: lodSampleStep,
      resolutionMeters: sourceResolutionMeters * lodSampleStep,
      pointCount: lodPointCount,
      chunks,
    })

    console.log(
      `lod ${lodLevel} (sampleStep ${lodSampleStep}): ${lodPointCount.toLocaleString()} points`,
    )
  }
  const finestLod = lods.at(-1)
  const pointCount = finestLod?.pointCount ?? 0

  const manifest = {
    format: 'satellite-point-cloud-v1',
    source: {
      coverage: 'elevation-test',
      generated: 'depth-geotiff+satellite-png',
      elevationFile,
      satelliteFile: path.basename(satelliteFile),
      pointCount,
      rasterWidth: width,
      rasterHeight: height,
      satelliteWidth: satellite.width,
      satelliteHeight: satellite.height,
      sampleStep,
      chunkColumns: rasterChunkColumns,
      chunkRows: rasterChunkRows,
      lodSteps,
    },
    display: { elevationExaggeration },
    bounds,
    elevation: elevationRange,
    lods,
  }

  await writeFile(
    path.join(outDir, 'points.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
  )

  console.log(
    `Generated satellite point cloud: ${pointCount.toLocaleString()} points`,
  )
  console.log(
    `Elevation: ${elevationRange.min.toFixed(2)}..${elevationRange.max.toFixed(2)} m (exaggeration x${elevationExaggeration})`,
  )
  console.log(`Wrote ${path.join(outDir, 'points.json')}`)
}

async function writeLocalTileMeshChunk({
  tile,
  layer,
  raw,
  tileBounds,
  chunksDir,
  lodLevel,
  aggregationSize,
  elevationExaggeration,
}) {
  const gridCols = Math.max(1, Math.ceil(layer.Width / aggregationSize))
  const gridRows = Math.max(1, Math.ceil(layer.Height / aggregationSize))
  const vertCols = gridCols + 1
  const vertRows = gridRows + 1
  const vertexCount = vertCols * vertRows
  const triangleCount = gridCols * gridRows * 2

  const corners = [
    pointOf(tile.Perimetr.NorthWest),
    pointOf(tile.Perimetr.NorthEast),
    pointOf(tile.Perimetr.SouthEast),
    pointOf(tile.Perimetr.SouthWest),
  ]
  const originLon =
    (corners[0].lon + corners[1].lon + corners[2].lon + corners[3].lon) / 4
  const originLat =
    (corners[0].lat + corners[1].lat + corners[2].lat + corners[3].lat) / 4
  const metersPerLon = 111320 * Math.cos(toRadians(originLat))

  const positions = new Float32Array(vertexCount * 3)
  const elevations = new Float32Array(vertexCount)
  let minElev = Number.POSITIVE_INFINITY
  let maxElev = Number.NEGATIVE_INFINITY

  for (let gr = 0; gr < vertRows; gr += 1) {
    const v = gridRows === 0 ? 0 : gr / gridRows
    const row = Math.min(layer.Height - 1, Math.round(v * (layer.Height - 1)))
    for (let gc = 0; gc < vertCols; gc += 1) {
      const u = gridCols === 0 ? 0 : gc / gridCols
      const col = Math.min(layer.Width - 1, Math.round(u * (layer.Width - 1)))
      const elev = raw.readFloatLE((row * layer.Width + col) * 4)
      const { lon, lat } = bilinearLocation(tile.Perimetr, u, v)

      const idx = gr * vertCols + gc
      positions[idx * 3] = (lon - originLon) * metersPerLon
      positions[idx * 3 + 1] = (lat - originLat) * METERS_PER_DEG_LAT
      positions[idx * 3 + 2] = elev * elevationExaggeration
      elevations[idx] = elev

      if (elev < minElev) minElev = elev
      if (elev > maxElev) maxElev = elev
    }
  }

  const indices = buildTriangulationIndices(gridCols, gridRows)
  const normals = computeNormals(positions, indices, vertexCount)
  const colors = buildElevationColors(elevations, minElev, maxElev)

  const chunkId = `lod-${lodLevel}-${tile.Id}`
  const chunkDir = path.join(chunksDir, chunkId)
  await mkdir(chunkDir, { recursive: true })

  await writeFile(path.join(chunkDir, 'positions.bin'), Buffer.from(positions.buffer))
  await writeFile(path.join(chunkDir, 'indices.bin'), Buffer.from(indices.buffer))
  await writeFile(path.join(chunkDir, 'normals.bin'), Buffer.from(normals.buffer))
  await writeFile(path.join(chunkDir, 'colors.bin'), Buffer.from(colors.buffer))

  const baseUrl = `/terrain/lods/lod-${lodLevel}/chunks/${chunkId}`
  return {
    id: chunkId,
    tileId: tile.Id,
    lodLevel,
    aggregationSize,
    vertexCount,
    triangleCount,
    gridCols,
    gridRows,
    coordinateOrigin: [originLon, originLat, 0],
    bounds: tileBounds,
    elevation: { min: minElev, max: maxElev },
    buffers: {
      positions: { url: `${baseUrl}/positions.bin`, type: 'Float32Array', size: 3 },
      indices: { url: `${baseUrl}/indices.bin`, type: 'Uint32Array', size: 1 },
      normals: { url: `${baseUrl}/normals.bin`, type: 'Float32Array', size: 3 },
      colors: { url: `${baseUrl}/colors.bin`, type: 'Uint8Array', size: 4 },
    },
  }
}

async function writeUkraineMeshChunk({
  chunkId,
  chunksDir,
  bounds,
  cellCols,
  cellRows,
  elevationExaggeration,
}) {
  const vertCols = cellCols + 1
  const vertRows = cellRows + 1
  const vertexCount = vertCols * vertRows
  const triangleCount = cellCols * cellRows * 2

  const originLon = (bounds.west + bounds.east) / 2
  const originLat = (bounds.south + bounds.north) / 2
  const metersPerLon = 111320 * Math.cos(toRadians(originLat))

  const positions = new Float32Array(vertexCount * 3)
  const elevations = new Float32Array(vertexCount)
  let minElev = Number.POSITIVE_INFINITY
  let maxElev = Number.NEGATIVE_INFINITY

  for (let gr = 0; gr < vertRows; gr += 1) {
    const v = cellRows === 0 ? 0 : gr / cellRows
    const lat = bounds.north - v * (bounds.north - bounds.south)
    for (let gc = 0; gc < vertCols; gc += 1) {
      const u = cellCols === 0 ? 0 : gc / cellCols
      const lon = bounds.west + u * (bounds.east - bounds.west)
      const elev = syntheticUkraineElevation(lon, lat)

      const idx = gr * vertCols + gc
      positions[idx * 3] = (lon - originLon) * metersPerLon
      positions[idx * 3 + 1] = (lat - originLat) * METERS_PER_DEG_LAT
      positions[idx * 3 + 2] = elev * elevationExaggeration
      elevations[idx] = elev

      if (elev < minElev) minElev = elev
      if (elev > maxElev) maxElev = elev
    }
  }

  const indices = buildTriangulationIndices(cellCols, cellRows)
  const normals = computeNormals(positions, indices, vertexCount)
  const colors = buildElevationColors(elevations, minElev, maxElev)

  const chunkDir = path.join(chunksDir, chunkId)
  await mkdir(chunkDir, { recursive: true })
  await writeFile(path.join(chunkDir, 'positions.bin'), Buffer.from(positions.buffer))
  await writeFile(path.join(chunkDir, 'indices.bin'), Buffer.from(indices.buffer))
  await writeFile(path.join(chunkDir, 'normals.bin'), Buffer.from(normals.buffer))
  await writeFile(path.join(chunkDir, 'colors.bin'), Buffer.from(colors.buffer))

  const baseUrl = `/terrain/chunks/${chunkId}`
  return {
    id: chunkId,
    vertexCount,
    triangleCount,
    coordinateOrigin: [originLon, originLat, 0],
    bounds,
    elevation: { min: minElev, max: maxElev },
    buffers: {
      positions: { url: `${baseUrl}/positions.bin`, type: 'Float32Array', size: 3 },
      indices: { url: `${baseUrl}/indices.bin`, type: 'Uint32Array', size: 1 },
      normals: { url: `${baseUrl}/normals.bin`, type: 'Float32Array', size: 3 },
      colors: { url: `${baseUrl}/colors.bin`, type: 'Uint8Array', size: 4 },
    },
  }
}

async function writeElevationPointChunk({
  chunkId,
  chunksDir,
  baseUrlPrefix,
  elevations,
  width,
  height,
  startCol,
  endCol,
  startRow,
  endRow,
  sampleStep,
  satellite,
  corners,
  elevationBase,
  elevationExaggeration,
  lodLevel,
}) {
  const sampledCols = Math.ceil((endCol - startCol) / sampleStep)
  const sampledRows = Math.ceil((endRow - startRow) / sampleStep)
  const pointCount = sampledCols * sampledRows
  const bounds = getUvBounds(
    corners,
    startCol / (width - 1),
    startRow / (height - 1),
    (endCol - 1) / (width - 1),
    (endRow - 1) / (height - 1),
  )
  const originLon = (bounds.west + bounds.east) / 2
  const originLat = (bounds.south + bounds.north) / 2
  const metersPerLon = 111320 * Math.cos(toRadians(originLat))
  const positions = new Float32Array(pointCount * 3)
  const colors = new Uint8Array(pointCount * 4)
  const elevationValues = new Float32Array(pointCount)
  let minElevation = Number.POSITIVE_INFINITY
  let maxElevation = Number.NEGATIVE_INFINITY

  for (let row = 0; row < sampledRows; row += 1) {
    const sourceRow = Math.min(endRow - 1, startRow + row * sampleStep)
    const v = height === 1 ? 0 : sourceRow / (height - 1)
    for (let col = 0; col < sampledCols; col += 1) {
      const sourceCol = Math.min(endCol - 1, startCol + col * sampleStep)
      const u = width === 1 ? 0 : sourceCol / (width - 1)
      const sourceIdx = sourceRow * width + sourceCol
      const idx = row * sampledCols + col
      const elev = elevations[sourceIdx]
      const { lon, lat } = bilinearCorners(corners, u, v)
      const color = samplePng(satellite, u, v)

      positions[idx * 3] = (lon - originLon) * metersPerLon
      positions[idx * 3 + 1] = (lat - originLat) * METERS_PER_DEG_LAT
      positions[idx * 3 + 2] = (elev - elevationBase) * elevationExaggeration
      colors[idx * 4] = color[0]
      colors[idx * 4 + 1] = color[1]
      colors[idx * 4 + 2] = color[2]
      colors[idx * 4 + 3] = color[3]
      elevationValues[idx] = elev

      if (elev < minElevation) minElevation = elev
      if (elev > maxElevation) maxElevation = elev
    }
  }

  const chunkDir = path.join(chunksDir, chunkId)
  await mkdir(chunkDir, { recursive: true })
  await writeFile(path.join(chunkDir, 'positions.bin'), Buffer.from(positions.buffer))
  await writeFile(path.join(chunkDir, 'colors.bin'), Buffer.from(colors.buffer))
  await writeFile(
    path.join(chunkDir, 'elevations.bin'),
    Buffer.from(elevationValues.buffer),
  )

  return {
    id: chunkId,
    pointCount,
    lodLevel,
    sampleStep,
    coordinateOrigin: [originLon, originLat, 0],
    bounds,
    elevation: { min: minElevation, max: maxElevation },
    buffers: {
      positions: {
        url: `${baseUrlPrefix}/${chunkId}/positions.bin`,
        type: 'Float32Array',
        size: 3,
      },
      colors: {
        url: `${baseUrlPrefix}/${chunkId}/colors.bin`,
        type: 'Uint8Array',
        size: 4,
      },
      elevations: {
        url: `${baseUrlPrefix}/${chunkId}/elevations.bin`,
        type: 'Float32Array',
        size: 1,
      },
    },
  }
}

function buildTriangulationIndices(gridCols, gridRows) {
  const vertCols = gridCols + 1
  const indices = new Uint32Array(gridCols * gridRows * 6)
  let idx = 0
  // Vertex layout in our coord frame:
  //   x = east (positive lon), y = north (positive lat), z = up
  //   gr = 0 → north edge (high y), gr = gridRows → south edge (low y)
  // Triangles are ordered CCW when viewed from above (+z), so face normals point up.
  for (let gr = 0; gr < gridRows; gr += 1) {
    for (let gc = 0; gc < gridCols; gc += 1) {
      const v00 = gr * vertCols + gc // NW
      const v10 = gr * vertCols + gc + 1 // NE
      const v01 = (gr + 1) * vertCols + gc // SW
      const v11 = (gr + 1) * vertCols + gc + 1 // SE
      // tri 1: NW -> SW -> SE  (CCW from above)
      indices[idx] = v00
      indices[idx + 1] = v01
      indices[idx + 2] = v11
      // tri 2: NW -> SE -> NE  (CCW from above)
      indices[idx + 3] = v00
      indices[idx + 4] = v11
      indices[idx + 5] = v10
      idx += 6
    }
  }
  return indices
}

function computeNormals(positions, indices, vertexCount) {
  const normals = new Float32Array(vertexCount * 3)
  for (let i = 0; i < indices.length; i += 3) {
    const i0 = indices[i] * 3
    const i1 = indices[i + 1] * 3
    const i2 = indices[i + 2] * 3
    const e1x = positions[i1] - positions[i0]
    const e1y = positions[i1 + 1] - positions[i0 + 1]
    const e1z = positions[i1 + 2] - positions[i0 + 2]
    const e2x = positions[i2] - positions[i0]
    const e2y = positions[i2 + 1] - positions[i0 + 1]
    const e2z = positions[i2 + 2] - positions[i0 + 2]
    // n = e1 × e2
    const nx = e1y * e2z - e1z * e2y
    const ny = e1z * e2x - e1x * e2z
    const nz = e1x * e2y - e1y * e2x
    normals[i0] += nx
    normals[i0 + 1] += ny
    normals[i0 + 2] += nz
    normals[i1] += nx
    normals[i1 + 1] += ny
    normals[i1 + 2] += nz
    normals[i2] += nx
    normals[i2 + 1] += ny
    normals[i2 + 2] += nz
  }
  for (let i = 0; i < vertexCount; i += 1) {
    const j = i * 3
    const len =
      Math.hypot(normals[j], normals[j + 1], normals[j + 2]) || 1
    normals[j] /= len
    normals[j + 1] /= len
    normals[j + 2] /= len
  }
  return normals
}

function buildElevationColors(elevations, minElev, maxElev) {
  // Hypsometric tint: low = dark green, mid = olive/brown, high = pale rock.
  const range = maxElev - minElev || 1
  const colors = new Uint8Array(elevations.length * 4)
  for (let i = 0; i < elevations.length; i += 1) {
    const t = (elevations[i] - minElev) / range
    const r = Math.round(80 + t * 175)
    const g = Math.round(130 + t * 50 - t * t * 70)
    const b = Math.round(80 + t * 90)
    colors[i * 4] = r
    colors[i * 4 + 1] = g
    colors[i * 4 + 2] = b
    colors[i * 4 + 3] = 255
  }
  return colors
}

function assertFloat32Layer(layer) {
  const expectedSize = layer.Width * layer.Height * 4
  if (layer.Size !== expectedSize) {
    throw new Error(
      `Layer ${layer.Id} is not float32 terrain: expected ${expectedSize} bytes, got ${layer.Size}`,
    )
  }
}

function scanFloat32Range(raw) {
  // Use a Float32Array view if the underlying buffer is 4-aligned; otherwise
  // fall back to per-byte reads.
  if (raw.byteOffset % 4 === 0 && raw.byteLength % 4 === 0) {
    const view = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength >> 2)
    let min = Number.POSITIVE_INFINITY
    let max = Number.NEGATIVE_INFINITY
    for (let i = 0; i < view.length; i += 1) {
      const v = view[i]
      if (v < min) min = v
      if (v > max) max = v
    }
    return { min, max }
  }
  let min = Number.POSITIVE_INFINITY
  let max = Number.NEGATIVE_INFINITY
  for (let offset = 0; offset < raw.byteLength; offset += 4) {
    const v = raw.readFloatLE(offset)
    if (v < min) min = v
    if (v > max) max = v
  }
  return { min, max }
}

function scanFloat32Values(values) {
  let min = Number.POSITIVE_INFINITY
  let max = Number.NEGATIVE_INFINITY
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i]
    if (Number.isNaN(value)) {
      continue
    }
    if (value < min) min = value
    if (value > max) max = value
  }
  return { min, max }
}

function toFloat32Raster(raster, expectedLength) {
  const values = Array.isArray(raster) ? raster[0] : raster
  if (!values || values.length !== expectedLength) {
    throw new Error(
      `Unexpected GeoTIFF raster length: expected ${expectedLength}, got ${
        values?.length ?? 0
      }`,
    )
  }
  return values instanceof Float32Array ? values : Float32Array.from(values)
}

function firstExistingPath(fileNames, dir) {
  for (const fileName of fileNames) {
    const candidate = path.join(dir, fileName)
    if (existsSync(candidate)) {
      return candidate
    }
  }
  return null
}

function getMetadataCorners(metadata) {
  const corners = metadata.gridCorners
  if (!corners?.topLeft || !corners?.topRight || !corners?.bottomRight || !corners?.bottomLeft) {
    throw new Error('metadata.json does not contain gridCorners')
  }
  return {
    topLeft: pointFromLatLon(corners.topLeft),
    topRight: pointFromLatLon(corners.topRight),
    bottomRight: pointFromLatLon(corners.bottomRight),
    bottomLeft: pointFromLatLon(corners.bottomLeft),
  }
}

function pointFromLatLon(value) {
  return {
    lat: value.latitude,
    lon: value.longitude,
  }
}

function getCornersBounds(corners) {
  const values = [
    corners.topLeft,
    corners.topRight,
    corners.bottomRight,
    corners.bottomLeft,
  ]
  return {
    west: Math.min(...values.map((value) => value.lon)),
    south: Math.min(...values.map((value) => value.lat)),
    east: Math.max(...values.map((value) => value.lon)),
    north: Math.max(...values.map((value) => value.lat)),
  }
}

function getUvBounds(corners, westU, northV, eastU, southV) {
  return getCornersBounds({
    topLeft: bilinearCorners(corners, westU, northV),
    topRight: bilinearCorners(corners, eastU, northV),
    bottomRight: bilinearCorners(corners, eastU, southV),
    bottomLeft: bilinearCorners(corners, westU, southV),
  })
}

function bilinearCorners(corners, u, v) {
  const a = (1 - u) * (1 - v)
  const b = u * (1 - v)
  const c = u * v
  const d = (1 - u) * v
  return {
    lat:
      a * corners.topLeft.lat +
      b * corners.topRight.lat +
      c * corners.bottomRight.lat +
      d * corners.bottomLeft.lat,
    lon:
      a * corners.topLeft.lon +
      b * corners.topRight.lon +
      c * corners.bottomRight.lon +
      d * corners.bottomLeft.lon,
  }
}

function samplePng(png, u, v) {
  const x = Math.min(png.width - 1, Math.max(0, Math.round(u * (png.width - 1))))
  const y = Math.min(png.height - 1, Math.max(0, Math.round(v * (png.height - 1))))
  const offset = (y * png.width + x) * 4
  return [
    png.data[offset],
    png.data[offset + 1],
    png.data[offset + 2],
    png.data[offset + 3] ?? 255,
  ]
}

function getTileBounds(tile) {
  const corners = [
    pointOf(tile.Perimetr.NorthWest),
    pointOf(tile.Perimetr.NorthEast),
    pointOf(tile.Perimetr.SouthEast),
    pointOf(tile.Perimetr.SouthWest),
  ]
  return {
    west: Math.min(...corners.map((c) => c.lon)),
    south: Math.min(...corners.map((c) => c.lat)),
    east: Math.max(...corners.map((c) => c.lon)),
    north: Math.max(...corners.map((c) => c.lat)),
  }
}

function makeEmptyBounds() {
  return {
    west: Number.POSITIVE_INFINITY,
    south: Number.POSITIVE_INFINITY,
    east: Number.NEGATIVE_INFINITY,
    north: Number.NEGATIVE_INFINITY,
  }
}

function expandBounds(target, source) {
  target.west = Math.min(target.west, source.west)
  target.south = Math.min(target.south, source.south)
  target.east = Math.max(target.east, source.east)
  target.north = Math.max(target.north, source.north)
}

function syntheticUkraineElevation(lon, lat) {
  const carpathians = gaussian(lon, lat, 24.3, 48.3, 1.6, 0.55, 1450)
  const crimea = gaussian(lon, lat, 34.2, 44.7, 1.0, 0.35, 850)
  const dniproLowland = gaussian(lon, lat, 33.8, 49.0, 3.6, 1.2, -80)
  const waves =
    90 * Math.sin((lon - 22) * 0.9) +
    55 * Math.cos((lat - 44) * 1.4) +
    35 * Math.sin((lon + lat) * 1.7)
  return Math.max(0, 160 + waves + carpathians + crimea + dniproLowland)
}

function gaussian(lon, lat, centerLon, centerLat, sigmaLon, sigmaLat, amplitude) {
  const dx = (lon - centerLon) / sigmaLon
  const dy = (lat - centerLat) / sigmaLat
  return amplitude * Math.exp(-0.5 * (dx * dx + dy * dy))
}

function bilinearLocation(perimetr, u, v) {
  const nw = pointOf(perimetr.NorthWest)
  const ne = pointOf(perimetr.NorthEast)
  const se = pointOf(perimetr.SouthEast)
  const sw = pointOf(perimetr.SouthWest)
  const a = (1 - u) * (1 - v)
  const b = u * (1 - v)
  const c = u * v
  const d = (1 - u) * v
  return {
    lat: a * nw.lat + b * ne.lat + c * se.lat + d * sw.lat,
    lon: a * nw.lon + b * ne.lon + c * se.lon + d * sw.lon,
  }
}

function pointOf(value) {
  return {
    lat: value.Latitude.DecimalDegrees,
    lon: value.Longitude.DecimalDegrees,
  }
}

function parseArgs(values) {
  const result = {}
  for (const value of values) {
    if (!value.startsWith('--')) {
      result.mapDir = value
      continue
    }
    const [key, rawValue = 'true'] = value.slice(2).split('=')
    result[key] = rawValue
  }
  return result
}

function toRadians(value) {
  return (value * Math.PI) / 180
}
