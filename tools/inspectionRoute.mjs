import { CatmullRomCurve3, Vector3 } from 'three'

export function inspectionRoute(corridor, point) {
    const centers = []
    for (let i = 0; i < corridor.length; i += 4) {
        centers.push(point((corridor[i] + corridor[i + 2]) / 2, (corridor[i + 1] + corridor[i + 3]) / 2))
    }
    const route = centers.map((_, i) => {
        const sum = new Vector3()
        for (let j = -4; j <= 4; j++) sum.add(centers[(i + j + centers.length) % centers.length])
        return point(sum.x / 9, sum.z / 9)
    })
    const path = new CatmullRomCurve3(route, true)
    path.arcLengthDivisions = centers.length * 5
    return path
}
