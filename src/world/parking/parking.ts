import type { Surface } from '../surface'
import { edgeRamp, halfWidth, laneEdge, lanes } from './lanes'

export const bounds = 60
export const storeBox = { minX: -44, maxX: 44, minZ: -60, maxZ: -44 }
export const facade = { minX: storeBox.minX, maxX: storeBox.maxX, z: storeBox.maxZ, height: 7.6 }
export const rows = [-34, -23, 23, 34]
export const curbs = [
    { x: 0, z: -26, height: .035 },
    { x: 0, z: -32, height: .06 }
]
const curbLanes = lanes.filter(lane => lane.curb)

export function materialAt(x: number, z: number) {
    if (z >= laneEdge) return laneHeight(x, z, curbLanes) > 0 ? 'curb' : 'asphalt'
    for (const curb of curbs) {
        if (Math.abs(x - curb.x) < 3.5 && Math.abs(z - curb.z) < .47) return 'curb'
    }
    return 'asphalt'
}

function hump(offset: number, radius: number) {
    if (Math.abs(offset) >= radius) return 0
    const t = offset / radius
    return (1 - t * t) ** 2
}

function laneHeight(x: number, z: number, profiles: typeof lanes) {
    for (const lane of profiles) {
        if (x <= lane.beginX || x >= lane.endX || Math.abs(z - lane.z) >= halfWidth) continue
        for (const obstacle of lane.obstacles) {
            const dz = z - obstacle.z
            if (Math.abs(dz) >= obstacle.halfWidth) continue
            const dx = Math.abs(x - obstacle.x - obstacle.skew * dz)
            if (dx >= lane.radius) continue

            const ramp = Math.max(0, dx - lane.halfTop)
            const edge = Math.max(0, Math.abs(dz) - obstacle.halfWidth + edgeRamp)
            return obstacle.height * hump(ramp, lane.ramp) * hump(edge, edgeRamp)
        }
    }
    return 0
}

export function heightAt(x: number, z: number) {
    if (z >= laneEdge) return laneHeight(x, z, lanes)
    if (Math.abs(x) >= 58 || z <= -43) return 0
    let h = .55 * hump(x - 31, 27) * hump(z, 42)
    if (Math.abs(x) < 5) {
        h += .024 * hump(x + .8, 1.2) * hump(z + 10, .8)
        h += .032 * hump(x - .8, 1.25) * hump(z + 15, .95)
        for (const curb of curbs) {
            const edge = Math.max(0, Math.abs(x - curb.x) - 3)
            const ramp = Math.max(0, Math.abs(z - curb.z) - .12)
            h += curb.height * hump(edge, .5) * hump(ramp, .35)
        }
    }
    return h
}

const normalStep = .005
const asphalt = { material: 'asphalt', friction: 1 } as const
const curb = { material: 'curb', friction: 1 } as const

export const parkingSurface: Surface = {
    staticContacts: true,
    heightAt,
    contactAt(x, z, normal) {
        normal.set(heightAt(x - normalStep, z) - heightAt(x + normalStep, z),
            2 * normalStep, heightAt(x, z - normalStep) - heightAt(x, z + normalStep)).normalize()
        return materialAt(x, z) === 'curb' ? curb : asphalt
    }
}
