import type { Course } from './lapTimer'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'

interface TrackFile {
    path: string
    bytes: number
    sha256: string
}

const parts = ['surface', 'walls', 'scene'] as const
type Part = typeof parts[number]

type StartPose = { x: number, y: number, z: number, yaw: number }

interface Manifest {
    id: 'tsukuba-full'
    formatVersion: 5
    course: Course
    physicsVersion: string
    start: StartPose
    gridStart: StartPose
    materials: { key: string, friction: number }[]
    files: Record<Part, TrackFile>
}

export interface TrackPackage {
    manifest: Manifest
    surface: Float32Array
    walls: Float32Array
    scene: Float32Array
}

function validPose(start: StartPose) {
    return start && [start.x, start.y, start.z, start.yaw].every(Number.isFinite)
}

function validate(manifest: Manifest) {
    if (manifest?.id !== 'tsukuba-full' || manifest.formatVersion !== 5 ||
        ![manifest.course?.left, manifest.course?.right].every(side =>
            Array.isArray(side) && side.length >= 6 && side.length % 2 === 0 && side.every(Number.isFinite)) ||
        !Array.isArray(manifest.course?.gates) || manifest.course.gates.length !== 3 ||
        !manifest.course.gates.every(gate => Array.isArray(gate) && gate.length === 4 && gate.every(Number.isFinite)) ||
        !Array.isArray(manifest.course.corridor) || manifest.course.corridor.length < 16 ||
        manifest.course.corridor.length % 4 || !manifest.course.corridor.every(Number.isFinite) ||
        typeof manifest.physicsVersion !== 'string' || !manifest.physicsVersion ||
        !validPose(manifest.start) || !validPose(manifest.gridStart) ||
        !Array.isArray(manifest.materials) || !manifest.materials.length ||
        !manifest.materials.every(m => typeof m?.key === 'string' && Number.isFinite(m.friction))) {
        throw new Error('Несовместимое описание трассы. Повторите npm run track.')
    }
    for (const part of parts) {
        const file = manifest.files?.[part]
        if (!file || !/^[\w-]+\.bin$/.test(file.path) || !/^[a-f0-9]{64}$/.test(file.sha256) ||
            !Number.isSafeInteger(file.bytes) || file.bytes <= 0 || file.bytes % (part === 'scene' ? 4 : part === 'walls' ? 36 : 40)) {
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

export async function readTrack(url: URL,
    progress: (received: number, total: number) => void,
    signal: AbortSignal) {
    const response = await fetch(url, { cache: 'no-store', signal })
    if (!response.ok || !response.headers.get('content-type')?.includes('json')) {
        throw new Error('Нет локального пакета Tsukuba. Выполните npm run track на компьютере со стендом.')
    }
    const manifest: Manifest = await response.json()
    validate(manifest)
    let cache: Cache | undefined
    try {
        cache = await window.caches?.open('tsukuba-full-v1')
    } catch {
        cache = undefined
    }
    const result: TrackPackage = { manifest, surface: new Float32Array(), walls: new Float32Array(), scene: new Float32Array() }
    const missing: Part[] = []
    let total = 0
    let received = 0
    const key = (file: TrackFile) => new URL(file.sha256, url).href
    for (const part of parts) {
        const file = manifest.files[part]
        const stored = await cache?.match(key(file)).then(r => r?.arrayBuffer()).catch(() => undefined)
        signal.throwIfAborted()
        if (stored && verified(new Uint8Array(stored), file)) {
            result[part] = new Float32Array(stored)
        } else {
            missing.push(part)
            total += file.bytes
        }
    }
    if (total) progress(0, total)
    for (const part of missing) {
        const file = manifest.files[part]
        const data = await download(new URL(file.path, url), file, signal, bytes => {
            received += bytes
            progress(received, total)
        })
        result[part] = new Float32Array(data.buffer)
        await cache?.put(key(file), new Response(data)).catch(() => undefined)
        signal.throwIfAborted()
    }
    return result
}
