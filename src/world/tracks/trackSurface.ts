import { Vector3 } from 'three'
import type { KerbProfile } from './trackPackage'
import { TrackKerbs } from './trackKerbs'
import { TrackWalls } from './trackWalls'
import type { Surface, SurfaceMaterial } from '../surface'

type TrackMaterial = { key: string, friction: number }

const cellSize = 1
const tileSize = cellSize / 8
const heightCacheSide = 16
const tileCacheSide = 64
const tileCacheMask = tileCacheSide - 1
const edgeTolerance = 1e-8
const penetrationAllowance = .5

function cell(value: number) {
    return Math.floor(value / cellSize)
}

function triangle(data: Float32Array, offset: number, material: TrackMaterial) {
    const x = data[offset]
    const y = data[offset + 1]
    const z = data[offset + 2]
    const bx = data[offset + 3] - x
    const by = data[offset + 4] - y
    const bz = data[offset + 5] - z
    const cx = data[offset + 6] - x
    const cy = data[offset + 7] - y
    const cz = data[offset + 8] - z
    const determinant = bx * cz - bz * cx
    if (Math.abs(determinant) < 1e-10) return

    const slopeX = (by * cz - bz * cy) / determinant
    const slopeZ = (bx * cy - by * cx) / determinant
    if (slopeX ** 2 + slopeZ ** 2 > 3) return

    const kind: SurfaceMaterial = material.key === 'KERB' || material.key === 'CURB' ? 'curb'
        : material.key === 'GRASS' ? 'grass' : material.key === 'GRAVEL' ? 'gravel' : 'asphalt'
    return {
        offset, x, y, z, slopeX, slopeZ, material,
        contact: { material: kind, friction: material.friction },
        ux: cz / determinant, uz: -cx / determinant,
        vx: -bz / determinant, vz: bx / determinant
    }
}

type Triangle = NonNullable<ReturnType<typeof triangle>>
type SurfaceTile = { x: number, z: number, faces: Triangle[] }

function height(face: Triangle, x: number, z: number) {
    return face.y + face.slopeX * (x - face.x) + face.slopeZ * (z - face.z)
}

function mayCover(face: Triangle, x: number, z: number, size: number) {
    const left = x - face.x
    const right = x + size - face.x
    const near = z - face.z
    const far = z + size - face.z

    // Чтобы округление у ребра не исключило опору, сохраняем порядок операций из faceAt.
    const maxU = (face.ux < 0 ? left : right) * face.ux + (face.uz < 0 ? near : far) * face.uz
    if (maxU < -edgeTolerance) return false
    const maxV = (face.vx < 0 ? left : right) * face.vx + (face.vz < 0 ? near : far) * face.vz
    if (maxV < -edgeTolerance) return false

    const minU = (face.ux < 0 ? right : left) * face.ux + (face.uz < 0 ? far : near) * face.uz
    const minV = (face.vx < 0 ? right : left) * face.vx + (face.vz < 0 ? far : near) * face.vz
    return minU + minV <= 1 + edgeTolerance
}

export class TrackSurface implements Surface {
    readonly staticContacts = true
    readonly walls?: TrackWalls
    readonly minimumHeight = Infinity
    private readonly kerbs?: TrackKerbs
    private readonly faces: Triangle[] = []
    private readonly minX = Infinity
    private readonly minZ = Infinity
    private readonly width: number
    private readonly offsets: Uint32Array
    private readonly indices: Uint32Array
    private readonly tiles = new Array<SurfaceTile | undefined>(tileCacheSide ** 2)
    private readonly heightBounds = new Array<{ x: number, z: number, height: number } | undefined>(heightCacheSide ** 2)

    constructor(data: Float32Array,
        materials: TrackMaterial[],
        walls?: Float32Array,
        kerbs?: KerbProfile[],
        readonly multiLevel = false) {

        if (kerbs?.length) this.kerbs = new TrackKerbs(kerbs)
        if (walls) this.walls = new TrackWalls(walls)
        if (data.length % 10 || !data.every(Number.isFinite)) throw new Error('Повреждена сетка покрытия')

        let maxX = -Infinity
        let maxZ = -Infinity
        for (let i = 0; i < data.length; i += 10) {
            const material = materials[data[i + 9]]
            if (!material || !Number.isFinite(material.friction) || material.friction < 0) {
                throw new Error('Неизвестный материал покрытия')
            }
            const face = triangle(data, i, material)
            if (!face) continue

            this.faces.push(face)
            this.minimumHeight = Math.min(this.minimumHeight, face.y, data[i + 4], data[i + 7])
            this.minX = Math.min(this.minX, cell(face.x), cell(data[i + 3]), cell(data[i + 6]))
            this.minZ = Math.min(this.minZ, cell(face.z), cell(data[i + 5]), cell(data[i + 8]))
            maxX = Math.max(maxX, cell(face.x), cell(data[i + 3]), cell(data[i + 6]))
            maxZ = Math.max(maxZ, cell(face.z), cell(data[i + 5]), cell(data[i + 8]))
        }
        if (!this.faces.length) throw new Error('В сетке нет опоры для колёс')

        this.width = maxX - this.minX + 1
        const cells = this.width * (maxZ - this.minZ + 1)
        this.offsets = new Uint32Array(cells + 1)
        this.visitCells(data, index => this.offsets[index]++)

        let count = 0
        for (let i = 0; i <= cells; i++) {
            count += this.offsets[i]
            this.offsets[i] = count
        }

        this.indices = new Uint32Array(count)
        this.visitCells(data, (index, face) => this.indices[--this.offsets[index]] = face)
        if (kerbs?.length) this.warmKerbContacts(kerbs)
    }

    private warmKerbContacts(profiles: KerbProfile[]) {
        // Иначе после разгона по асфальту V8 переоптимизирует запросы опоры при первом наезде.
        const normal = new Vector3()
        let remaining = 2048
        for (const { sections } of profiles) {
            for (const [x, z, outerX, outerZ] of sections) {
                for (let i = 1; i <= 32; i++) {
                    const px = x + (outerX - x) * i / 33
                    const pz = z + (outerZ - z) * i / 33
                    this.heightAt(px, pz)
                    this.contactAt(px, pz, normal)
                    if (--remaining === 0) return
                }
            }
        }
    }

    private visitCells(data: Float32Array, visit: (index: number, face: number) => void) {
        for (let f = this.faces.length - 1; f >= 0; f--) {
            const face = this.faces[f]
            const { offset: i, x, z } = face
            const left = cell(Math.min(x, data[i + 3], data[i + 6])) - this.minX
            const right = cell(Math.max(x, data[i + 3], data[i + 6])) - this.minX
            const first = cell(Math.min(z, data[i + 5], data[i + 8])) - this.minZ
            const last = cell(Math.max(z, data[i + 5], data[i + 8])) - this.minZ
            for (let row = first; row <= last; row++) {
                const minZ = (row + this.minZ) * cellSize
                for (let col = left; col <= right; col++) {
                    const minX = (col + this.minX) * cellSize
                    if (mayCover(face, minX, minZ, cellSize)) visit(row * this.width + col, f)
                }
            }
        }
    }

    private tileFaces(x: number, z: number) {
        const tx = Math.floor(x / tileSize)
        const tz = Math.floor(z / tileSize)
        const slot = (tz & tileCacheMask) * tileCacheSide + (tx & tileCacheMask)
        let tile = this.tiles[slot]
        if (tile && tile.x === tx && tile.z === tz) return tile.faces

        const column = cell(x) - this.minX
        if (column < 0 || column >= this.width) return
        const index = (cell(z) - this.minZ) * this.width + column
        if (index < 0 || index >= this.offsets.length - 1) return

        if (!tile) {
            tile = { x: tx, z: tz, faces: [] }
            this.tiles[slot] = tile
        } else {
            tile.x = tx
            tile.z = tz
        }

        const faces = tile.faces
        let count = 0
        for (let i = this.offsets[index]; i < this.offsets[index + 1]; i++) {
            const face = this.faces[this.indices[i]]
            if (mayCover(face, tx * tileSize, tz * tileSize, tileSize)) faces[count++] = face
        }
        faces.length = count
        return faces
    }

    private faceAt(x: number, z: number, referenceY = Infinity) {
        const faces = this.tileFaces(x, z)
        if (!faces) return

        let top: Triangle | undefined
        for (const face of faces) {
            const dx = x - face.x
            const dz = z - face.z
            const u = dx * face.ux + dz * face.uz
            if (u < -edgeTolerance) continue
            const v = dx * face.vx + dz * face.vz
            if (v < -edgeTolerance || u + v > 1 + edgeTolerance) continue
            if (this.multiLevel && height(face, x, z) > referenceY + penetrationAllowance) continue
            if (!top || height(face, x, z) > height(top, x, z)) top = face
        }
        return top
    }

    materialAt(x: number, z: number) {
        return this.faceAt(x, z)?.material.key
    }

    private reliefAt(face: Triangle, x: number, z: number, normal?: Vector3) {
        if (normal) normal.set(-face.slopeX, 1, -face.slopeZ)
        const relief = this.kerbs && face.contact.material === 'curb' ? this.kerbs.reliefAt(x, z, normal) : 0
        if (normal) normal.normalize()
        return relief
    }

    private cellMaximumHeight(x: number, z: number) {
        const mask = heightCacheSide - 1
        const slot = (z & mask) * heightCacheSide + (x & mask)
        const cached = this.heightBounds[slot]
        if (cached && cached.x === x && cached.z === z) return cached.height

        const column = x - this.minX
        if (column < 0 || column >= this.width) return -Infinity
        const index = (z - this.minZ) * this.width + column
        if (index < 0 || index >= this.offsets.length - 1) return -Infinity

        let maximum = -Infinity
        for (let i = this.offsets[index]; i < this.offsets[index + 1]; i++) {
            const face = this.faces[this.indices[i]]
            if (this.kerbs && face.contact.material === 'curb') {
                maximum = Infinity
                break
            }
            // Экстраполяция до угла ячейки учитывает и допуск на выход за ребро треугольника.
            const px = (face.slopeX < 0 ? x : x + 1) * cellSize
            const pz = (face.slopeZ < 0 ? z : z + 1) * cellSize
            maximum = Math.max(maximum, height(face, px, pz))
        }

        if (cached) {
            cached.x = x
            cached.z = z
            cached.height = maximum
        } else {
            this.heightBounds[slot] = { x, z, height: maximum }
        }
        return maximum
    }

    maximumHeightIn(minX: number, minZ: number, maxX: number, maxZ: number) {
        const left = cell(minX)
        const right = cell(maxX)
        const first = cell(minZ)
        const last = cell(maxZ)
        if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right)
            || !Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return Infinity

        let maximum = -Infinity
        for (let z = first; z <= last; z++) {
            for (let x = left; x <= right; x++) {
                maximum = Math.max(maximum, this.cellMaximumHeight(x, z))
            }
        }
        return maximum
    }

    heightAt(x: number, z: number, referenceY?: number) {
        const face = this.faceAt(x, z, referenceY)
        return face ? height(face, x, z) + this.reliefAt(face, x, z) : -Infinity
    }

    contactAt(x: number, z: number, normal: Vector3, referenceY?: number) {
        const face = this.faceAt(x, z, referenceY)
        if (!face) return
        this.reliefAt(face, x, z, normal)
        return face.contact
    }

    sample(x: number, z: number, referenceY?: number) {
        const face = this.faceAt(x, z, referenceY)
        if (!face) return
        const normal = new Vector3()
        const relief = this.reliefAt(face, x, z, normal)
        return { height: height(face, x, z) + relief, normal, material: face.material }
    }
}
