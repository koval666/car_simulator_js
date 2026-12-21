import type { Vector3 } from 'three'
import type { KerbProfile } from './trackPackage'

type Section = KerbProfile['sections'][number]

function strip(start: Section, end: Section, distance: number, profile: KerbProfile) {
    const [x, z, outerX, outerZ] = start
    const alongX = end[0] - x
    const alongZ = end[1] - z
    const acrossX = outerX - x
    const acrossZ = outerZ - z
    const bendX = end[2] - outerX - alongX
    const bendZ = end[3] - outerZ - alongZ
    const length = Math.hypot(alongX + bendX / 2, alongZ + bendZ / 2)
    const determinant = alongX * acrossZ - alongZ * acrossX
    return {
        x, z, alongX, alongZ, acrossX, acrossZ, bendX, bendZ, determinant,
        curvature: alongZ * bendX - alongX * bendZ,
        distance, length, halfHeight: profile.height * .5, phase: profile.phase,
        frequency: 2 * Math.PI / profile.pitch, total: 0, fade: 0
    }
}

type Strip = ReturnType<typeof strip>

function smooth(t: number) {
    return t * t * (3 - 2 * t)
}

function derivative(t: number) {
    return 6 * t * (1 - t)
}

function reliefAt(part: Strip, x: number, z: number, normal?: Vector3) {
    const px = x - part.x
    const pz = z - part.z
    const { alongX, alongZ, acrossX, acrossZ, bendX, bendZ, determinant } = part

    // Обратная билинейная интерполяция без диагонального шва и потери точности на прямых.
    const c = px * acrossZ - pz * acrossX
    const b = determinant - px * bendZ + pz * bendX
    const root = b * b - 4 * part.curvature * c
    if (root <= 0) return
    const u = 2 * c / (b + Math.sign(determinant) * Math.sqrt(root))
    if (!(u >= -1e-9 && u <= 1 + 1e-9)) return
    const crossX = acrossX + u * bendX
    const crossZ = acrossZ + u * bendZ
    const v = ((px - u * alongX) * crossX + (pz - u * alongZ) * crossZ) / (crossX * crossX + crossZ * crossZ)
    if (!(v > 0 && v < 1)) return

    const { fade, frequency, halfHeight, phase } = part
    const distance = part.distance + part.length * u
    const end = Math.min(1, Math.max(0, Math.min(distance, part.total - distance)) / fade)
    const widthRate = v < .75 ? 1 / .75 : -4
    const width = v < .75 ? v * widthRate : (v - 1) * widthRate
    const angle = (distance - phase) * frequency
    const rise = halfHeight * (1 + Math.cos(angle))
    const envelope = smooth(end)
    const amplitude = smooth(width)

    if (normal) {
        const endRate = derivative(end) * (distance < part.total / 2 ? 1 : -1) / fade
        const riseRate = -halfHeight * Math.sin(angle) * frequency
        const du = (riseRate * envelope + rise * endRate) * amplitude * part.length
        const dv = rise * envelope * derivative(width) * widthRate
        const tangentX = alongX + v * bendX
        const tangentZ = alongZ + v * bendZ
        const jacobian = tangentX * crossZ - tangentZ * crossX
        normal.x -= (du * crossZ - dv * tangentZ) / jacobian
        normal.z -= (dv * tangentX - du * crossX) / jacobian
    }
    return rise * envelope * amplitude
}

export class TrackKerbs {
    private readonly rows = new Map<number, Map<number, Strip[]>>()

    constructor(profiles: KerbProfile[]) {
        for (const profile of profiles) {
            const parts: Strip[] = []
            let distance = 0
            for (let i = 1; i < profile.sections.length; i++) {
                const start = profile.sections[i - 1]
                const end = profile.sections[i]
                const part = strip(start, end, distance, profile)
                parts.push(part)
                distance += part.length
                this.index(part, start, end)
            }
            for (const part of parts) {
                part.total = distance
                part.fade = Math.min(profile.pitch, distance / 2)
            }
        }
    }

    private index(part: Strip, start: Section, end: Section) {
        const left = Math.floor(Math.min(start[0], start[2], end[0], end[2]))
        const right = Math.floor(Math.max(start[0], start[2], end[0], end[2]))
        const first = Math.floor(Math.min(start[1], start[3], end[1], end[3]))
        const last = Math.floor(Math.max(start[1], start[3], end[1], end[3]))
        for (let z = first; z <= last; z++) {
            let row = this.rows.get(z)
            if (!row) this.rows.set(z, row = new Map())
            for (let x = left; x <= right; x++) {
                const parts = row.get(x)
                if (parts) parts.push(part)
                else row.set(x, [part])
            }
        }
    }

    reliefAt(x: number, z: number, normal?: Vector3) {
        const parts = this.rows.get(Math.floor(z))?.get(Math.floor(x))
        if (!parts) return 0
        for (let i = 0; i < parts.length; i++) {
            const relief = reliefAt(parts[i], x, z, normal)
            if (relief !== undefined) return relief
        }
        return 0
    }
}
