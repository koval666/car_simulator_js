import type { Course } from './course'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'

interface TrackFile {
    path: string
    bytes: number
    sha256: string
}

const common = ['surface', 'walls', 'scene', 'wear', 'grain', 'normal', 'grass', 'gravel'] as const
export type Quality = 'high' | 'compact'
type Part = typeof common[number] | Quality
type Progress = (received: number, total: number) => void | Promise<void>

type StartPose = { x: number, y: number, z: number, yaw: number }

export interface KerbProfile {
    sections: [number, number, number, number][]
    pitch: number
    height: number
    phase: number
}

export type CeilingLights = {
    height: number
    segments: [number, number, number, number][]
    timingBoard?: [number, number, number, number]
}

interface Manifest {
    id: string
    ceilingLights?: CeilingLights
    formatVersion: 8 | 9
    kerbs?: KerbProfile[]
    blendedVertices: number
    foliageStart: number
    course: Course
    physicsVersion: string
    start: StartPose
    gridStart: StartPose
    pitStarts: StartPose[]
    materials: { key: string, friction: number }[]
    files: Record<Part, TrackFile> & { bannersHigh?: TrackFile, bannersCompact?: TrackFile }
}

export interface TrackPackage {
    manifest: Manifest
    surface: Float32Array
    walls: Float32Array
    scene: ArrayBuffer
    textures: ArrayBuffer[]
    scenery: { base: ArrayBuffer, banners?: ArrayBuffer }
}

function validPose(start: StartPose) {
    return start && [start.x, start.y, start.z, start.yaw].every(Number.isFinite)
}

function validKerb(profile: KerbProfile) {
    if (!Array.isArray(profile?.sections) || profile.sections.length < 2 || profile.sections.length > 4096 ||
        ![profile.pitch, profile.height, profile.phase].every(Number.isFinite) ||
        profile.pitch < .6 || profile.pitch > 3 || profile.height <= 0 || profile.height > .03 ||
        profile.phase < 0 || profile.phase >= profile.pitch) return false

    let orientation = 0
    for (const [i, section] of profile.sections.entries()) {
        if (!Array.isArray(section) || section.length !== 4 ||
            !section.every(value => Number.isFinite(value) && Math.abs(value) <= 1e6)) return false
        const [ax, az, bx, bz] = section
        const width = Math.hypot(bx - ax, bz - az)
        if (width < .1 || width > 5) return false
        if (!i) continue

        const [cx, cz, dx, dz] = profile.sections[i - 1]
        for (const [x, z] of [[ax - cx, az - cz], [bx - dx, bz - dz]]) {
            if (Math.hypot(x, z) > 5) return false
            for (const cross of [x * (bz - az) - z * (bx - ax), x * (dz - cz) - z * (dx - cx)]) {
                if (!orientation) orientation = Math.sign(cross)
                if (orientation * cross < 1e-5) return false
            }
        }
    }
    return true
}

function validate(manifest: Manifest, expectedId: string) {
    if (manifest?.id !== expectedId || ![8, 9].includes(manifest.formatVersion) ||
        !Number.isSafeInteger(manifest.blendedVertices) || manifest.blendedVertices < 0 || manifest.blendedVertices % 3 ||
        !Number.isInteger(manifest.foliageStart) || manifest.foliageStart < 0 || manifest.foliageStart > 256 ||
        ![manifest.course?.left, manifest.course?.right].every(side =>
            Array.isArray(side) && side.length >= 6 && side.length % 2 === 0 && side.every(Number.isFinite)) ||
        !Array.isArray(manifest.course?.gates) || manifest.course.gates.length !== 3 ||
        !manifest.course.gates.every(gate => Array.isArray(gate) && gate.length === 4 && gate.every(Number.isFinite)) ||
        !Array.isArray(manifest.course.corridor) || manifest.course.corridor.length < 16 ||
        manifest.course.corridor.length % 4 || !manifest.course.corridor.every(Number.isFinite) ||
        typeof manifest.physicsVersion !== 'string' || !manifest.physicsVersion ||
        !validPose(manifest.start) || !validPose(manifest.gridStart) ||
        !Array.isArray(manifest.pitStarts) || !manifest.pitStarts.length || !manifest.pitStarts.every(validPose) ||
        !Array.isArray(manifest.materials) || !manifest.materials.length ||
        !manifest.materials.every(m => typeof m?.key === 'string' && Number.isFinite(m.friction))) {
        throw new Error('Несовместимая версия или идентификатор трассы. Обновите страницу.')
    }
    const { pitLane } = manifest.course
    if (pitLane !== undefined && (!Array.isArray(pitLane) || pitLane.length < 4 ||
        pitLane.length % 2 || !pitLane.every(Number.isFinite))) {
        throw new Error('Некорректная линия пит-лейна')
    }
    const lights = manifest.ceilingLights
    const validSegment = (s: number[]) => Array.isArray(s) && s.length === 4 && s.every(Number.isFinite) &&
        Math.hypot(s[2] - s[0], s[3] - s[1]) > .01
    if (lights !== undefined && (!Number.isFinite(lights?.height) || !Array.isArray(lights.segments) ||
        !lights.segments.length || lights.segments.length > 1024 ||
        !lights.segments.every(validSegment) ||
        (lights.timingBoard !== undefined && !validSegment(lights.timingBoard)))) {
        throw new Error('Некорректная геометрия потолочных светильников')
    }
    if (manifest.formatVersion === 9) {
        if (!Array.isArray(manifest.kerbs) || !manifest.kerbs.length || !manifest.kerbs.every(validKerb)) {
            throw new Error('Некорректное рифление поребриков')
        }
    } else if (manifest.kerbs !== undefined) throw new Error('Рифление требует пакета трассы v9')
    const valid = manifest.course.validSurfaces
    if (valid !== undefined && (!Array.isArray(valid) || !valid.length ||
        !valid.every(key => key !== 'PITS' && manifest.materials.some(m => m.key === key)))) {
        throw new Error('Некорректные покрытия для зачёта круга')
    }
    const hasBanners = manifest.files?.bannersHigh !== undefined || manifest.files?.bannersCompact !== undefined
    const banners = hasBanners ? ['bannersHigh', 'bannersCompact'] as const : []
    for (const part of [...common, 'high', 'compact', ...banners] as const) {
        const file = manifest.files?.[part]
        if (!file || !/^[\w-]+\.(bin|jpg|ktx2)$/.test(file.path) || !/^[a-f0-9]{64}$/.test(file.sha256) ||
            !Number.isSafeInteger(file.bytes) || file.bytes <= 0 || file.bytes > 128 * 1024 * 1024 ||
            file.bytes % (part === 'surface' ? 40 : part === 'walls' ? 36 : 1)) {
            throw new Error('Некорректное описание файла ' + part)
        }
    }
}

function verified(data: Uint8Array, file: TrackFile) {
    return data.length === file.bytes && bytesToHex(sha256(data)) === file.sha256
}

async function download(url: URL,
    file: TrackFile,
    signal: AbortSignal,
    progress: (bytes: number) => void) {
    const response = await fetch(url, { cache: 'no-store', signal })
    if (!response.ok || !response.body) throw new Error('Не удалось получить ' + file.path)
    const stream = response.body.getReader()
    const data = new Uint8Array(file.bytes)
    let offset = 0
    while (true) {
        const { done, value } = await stream.read()
        if (done) break
        if (offset + value.length > file.bytes) {
            await stream.cancel()
            throw new Error('Неверный размер файла ' + file.path)
        }
        data.set(value, offset)
        offset += value.length
        progress(value.length)
    }
    if (offset !== file.bytes || !verified(data, file)) throw new Error('Повреждён файл ' + file.path)
    return data
}

function sceneryFiles({ files }: Manifest, quality: Quality) {
    const banners = quality === 'high' ? files.bannersHigh : files.bannersCompact
    return banners ? [files[quality], banners] : [files[quality]]
}

export async function readTrack(url: URL,
    expectedId: string,
    progress: Progress,
    signal: AbortSignal,
    quality: Quality): Promise<TrackPackage> {
    const response = await fetch(url, { cache: 'no-store', signal })
    if (!response.ok || !response.headers.get('content-type')?.includes('json')) {
        throw new Error('Пакет трассы недоступен. Проверьте подключение и наличие манифеста.')
    }
    const manifest: Manifest = await response.json()
    validate(manifest, expectedId)
    const files = [...common.map(part => manifest.files[part]), ...sceneryFiles(manifest, quality)]
    const [surface, walls, scene, wear, grain, normal, grass, gravel, base, banners] =
        await readFiles(url, files, progress, signal)
    return { manifest, surface: new Float32Array(surface), walls: new Float32Array(walls),
        scene, textures: [wear, grain, normal, grass, gravel], scenery: { base, banners } }
}

export async function readScenery(url: URL,
    manifest: Manifest,
    quality: Quality,
    progress: Progress,
    signal: AbortSignal) {
    const [base, banners] = await readFiles(url, sceneryFiles(manifest, quality), progress, signal)
    return { base, banners }
}

async function readFiles(url: URL,
    files: TrackFile[],
    progress: Progress,
    signal: AbortSignal) {
    signal.throwIfAborted()
    let cache: Cache | undefined
    try {
        cache = await window.caches?.open('track-files-v1')
    } catch {
        cache = undefined
    }
    const result = new Map<TrackFile, ArrayBuffer>()
    const missing: TrackFile[] = []
    let total = 0
    let received = 0
    const key = (file: TrackFile) => new URL('../' + file.sha256, url).href
    for (const file of files) {
        const stored = await cache?.match(key(file)).then(r => r?.arrayBuffer()).catch(() => undefined)
        signal.throwIfAborted()
        if (stored && verified(new Uint8Array(stored), file)) {
            result.set(file, stored)
        } else {
            missing.push(file)
            total += file.bytes
        }
    }
    if (total) await progress(0, total)
    for (const file of missing) {
        signal.throwIfAborted()
        const data = await download(new URL(file.path, url), file, signal, bytes => {
            signal.throwIfAborted()
            received += bytes
            progress(received, total)
        })
        result.set(file, data.buffer)
        await cache?.put(key(file), new Response(data)).catch(() => undefined)
        signal.throwIfAborted()
    }
    return files.map(file => result.get(file)!)
}
