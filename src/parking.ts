export const bounds = 60
export const storeBox = { minX: -44, maxX: 44, minZ: -60, maxZ: -44 }
export const rows = [-34, -23, 23, 34]
export const curbs = [
    { x: 0, z: -26, height: .035 },
    { x: 0, z: -32, height: .06 }
]

function hump(offset: number, radius: number) {
    if (Math.abs(offset) >= radius) return 0
    const t = offset / radius
    return (1 - t * t) ** 2
}

export function heightAt(x: number, z: number) {
    if (Math.abs(x) >= 58 || z <= -43 || z >= 58) return 0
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
