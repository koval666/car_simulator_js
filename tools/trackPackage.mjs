import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { inspectWalls } from './inspectWalls.mjs'

export function sections(readSource, path) {
    const lines = readSource(path).toString('utf8').split(/\r?\n/)
    const entries = []
    for (const raw of lines) {
        const line = raw.trim()
        if (line.startsWith('[')) entries.push({})
        const pair = line.match(/^(\w+)\s*=\s*([^;]*)/)
        if (pair) entries.at(-1)[pair[1]] = pair[2].trim()
    }
    if (!entries.length) throw new Error('Нет записей в ' + path)
    return entries
}

function writeBinary(target, path, numbers) {
    const data = Buffer.isBuffer(numbers) || numbers instanceof Float32Array ? numbers : new Float32Array(numbers)
    writeFileSync(join(target, path), data)
    return {path, bytes: data.byteLength, sha256: createHash('sha256').update(data).digest('hex')}
}

export function writePackage(target, id, output, materials, {start, gridStart, pitStarts, course, kerbs}) {
    if ((output.textures.vertices.length + output.blended.length) / 6 > 3000000) {
        throw new Error('Упростите окружение до миллиона текстурированных треугольников')
    }
    const walls = new Float32Array(output.walls)
    inspectWalls(id, walls)
    mkdirSync(target, {recursive: true})
    const blendedVertices = output.blended.length / 6
    for (const value of output.blended) output.textures.vertices.push(value)
    const scenery = output.textures.encodeScenery()
    const [wear, grain, normal] = output.textures.asphaltMaps
    const [grass, gravel] = output.textures.groundMaps
    const layers = Array.from(output.textures.layers.values())
    const foliageStart = layers.find(layer => layer.foliage)?.index ?? layers.length
    if (!grass || !gravel) throw new Error('Нет текстур обочин')
    const files = {
        surface: writeBinary(target, 'surface.bin', output.surface),
        walls: writeBinary(target, 'walls.bin', walls),
        scene: writeBinary(target, 'scene.bin', output.textures.pack(output.scene)),
        wear: writeBinary(target, 'wear.jpg', wear),
        grain: writeBinary(target, 'grain.jpg', grain),
        normal: writeBinary(target, 'normal.jpg', normal),
        grass: writeBinary(target, 'grass.jpg', grass),
        gravel: writeBinary(target, 'gravel.jpg', gravel),
        high: writeBinary(target, 'high.ktx2', scenery.high),
        compact: writeBinary(target, 'compact.ktx2', scenery.compact)
    }
    if (output.banners) {
        files.bannersHigh = writeBinary(target, 'banners-high.ktx2', output.banners.high)
        files.bannersCompact = writeBinary(target, 'banners-compact.ktx2', output.banners.compact)
    }
    const physics = [files.surface, files.walls, materials]
    if (course.validSurfaces) physics.push(course.validSurfaces, course.gates)
    const formatVersion = kerbs?.length ? 9 : 8
    if (formatVersion === 9) physics.push({formatVersion, kerbs})
    const physicsVersion = createHash('sha256').update(JSON.stringify(physics)).digest('hex')
    const manifest = {id, formatVersion, foliageStart, blendedVertices, physicsVersion, start, gridStart, pitStarts, materials, files, course}
    if (output.ceilingLights) manifest.ceilingLights = output.ceilingLights
    if (formatVersion === 9) manifest.kerbs = kerbs
    writeManifest(target, manifest)
    return files
}

export function writeManifest(target, manifest) {
    const json = JSON.stringify(manifest, null, 2).replace(/"(corridor|left|right|pitLane)": \[[^\]]*\]/g,
        (_, key) => '"' + key + '": ' + JSON.stringify(manifest.course[key]))
        .replace(/"(sections|segments)": (\[\s*(?:\[[^\]]+\],?\s*)+\])/g,
            (_, key, sections) => '"' + key + '": ' + JSON.stringify(JSON.parse(sections)))
    writeFileSync(join(target, 'manifest.json'), json + '\n')
}
