import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Vector3 } from 'three'
import { inspectionRoute } from './inspectionRoute.mjs'
import { supportSampler } from './lap.mjs'
import { kerbProfiles } from './kerbProfiles.mjs'

function locateOnCourse(corridor, sample) {
    const path = inspectionRoute(corridor, (x, z) => new Vector3(x, sample(x, z)?.height ?? 0, z))
    const length = path.getLength()
    const route = Array.from({length: Math.ceil(length)}, (_, distance) => {
        const {x, z} = path.getPointAt(distance / length)
        return {x, z, distance}
    })
    return ([x, , z]) => {
        let best = Infinity
        let nearest
        for (const p of route) {
            const d = (p.x - x) ** 2 + (p.z - z) ** 2
            if (d < best) {
                nearest = p
                best = d
            }
        }
        return {distanceM: Math.round(nearest.distance), offsetM: Math.round(Math.sqrt(best) * 10) / 10}
    }
}

function compareMesh(source, surface, materials) {
    const {vertices, indices, offset, key, mesh} = source
    const triangles = []
    for (let i = 0; i < indices.length; i += 3) {
        const base = offset + i / 3 * 10
        const face = []
        for (let v = 0; v < 3; v++) {
            const point = []
            for (let axis = 0; axis < 3; axis++) {
                const value = surface[base + v * 3 + axis]
                if (value !== Math.fround(vertices[indices[i + v] * 3 + axis])) {
                    throw new Error('Геометрия поребрика изменилась при переносе ' + mesh + ', грань ' + i / 3)
                }
                point.push(value)
            }
            face.push(point)
        }
        if (materials[surface[base + 9]]?.key !== key) throw new Error('Проверьте материал поребрика ' + mesh)
        triangles.push(face)
    }
    return triangles
}

export class KerbReport {
    #sources = []

    collect(file, mesh, key, drawn, offset) {
        const {name, vertices, indices} = mesh
        const original = name.match(/^\d+([A-Z]+)/)?.[1]
        if (![original, key].some(k => k === 'KERB' || k === 'CURB' || k === 'BUMP')) return
        this.#sources.push({file, mesh: name, original, key, drawn, offset, vertices, indices})
    }

    measure(target, materials, course, surfaceHash) {
        const bytes = readFileSync(join(target, 'surface.bin'))
        const surface = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4)
        const sample = supportSampler(surface)
        const locate = locateOnCourse(course.corridor, sample)
        const sections = []
        let faces = 0
        for (const source of this.#sources) {
            const {file, mesh, original, key, drawn} = source
            const triangles = compareMesh(source, surface, materials)
            faces += triangles.length
            const profiles = kerbProfiles(triangles, (x, z) => {
                const hit = sample(x, z)
                if (!hit) return null
                const isOwn = hit.offset >= source.offset && hit.offset < source.offset + triangles.length * 10
                return {height: hit.height, key: materials[hit.material].key, isOwn}
            })
            for (const profile of profiles) {
                sections.push({file, mesh, original, key, drawn, from: locate(profile.start), to: locate(profile.end), ...profile})
            }
        }
        sections.sort((a, b) => a.from.distanceM - b.from.distanceM)
        return {surfaceHash, meshes: this.#sources.length, faces, sections}
    }
}
