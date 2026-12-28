import { Box3, Plane, Triangle, Vector2, Vector3 } from 'three'

const tolerance = .0002

function split(polygon, plane) {
    const inside = [], outside = []
    for (let i = 0; i < polygon.length; i++) {
        const a = polygon[i], b = polygon[(i + 1) % polygon.length]
        const da = plane.distanceToPoint(a.position), db = plane.distanceToPoint(b.position)
        if (da >= 0) inside.push(a)
        if (da <= 0) outside.push(a)
        if (da * db < 0) {
            const t = da / (da - db)
            const point = {position: a.position.clone().lerp(b.position, t), uv: a.uv.clone().lerp(b.uv, t)}
            inside.push(point)
            outside.push(point)
        }
    }
    return {inside, outside}
}

function area(points) {
    let sum = 0
    for (let i = 2; i < points.length; i++) {
        sum += new Triangle(points[0].position, points[i - 1].position, points[i].position).getArea()
    }
    return sum
}

function subtract(polygon, face) {
    let overlap = polygon
    const fragments = []
    for (const edge of face.edges) {
        const {inside, outside} = split(overlap, edge)
        if (inside.length < 3) return [polygon]
        if (outside.length >= 3) fragments.push(outside)
        overlap = inside
    }
    return area(overlap) > 1e-7 ? fragments : [polygon]
}

export class SceneryFaces {
    constructor(cellSize = 6) {
        this.cellSize = cellSize
    }

    cells = new Map()
    clipped = 0

    candidates(face) {
        const {cellSize} = this
        const {min, max} = face.bounds
        const nearby = new Set()
        for (let x = Math.floor(min.x / cellSize); x <= Math.floor(max.x / cellSize); x++) {
            for (let z = Math.floor(min.z / cellSize); z <= Math.floor(max.z / cellSize); z++) {
                const key = x + ':' + z
                if (!this.cells.has(key)) this.cells.set(key, [])
                const cell = this.cells.get(key)
                for (const other of cell) {
                    if (face.bounds.intersectsBox(other.bounds)) nearby.add(other)
                }
                cell.push(face)
            }
        }
        return nearby
    }

    append(vertices, mesh, indices, layer) {
        const points = indices.map(i => new Vector3().fromArray(mesh.vertices, 3 * i))
        const plane = new Plane().setFromCoplanarPoints(...points)
        if (!plane.normal.lengthSq()) return
        const bounds = new Box3().setFromPoints(points).expandByScalar(tolerance)
        const edges = points.map((point, i) => {
            const side = points[(i + 1) % 3].clone().sub(point)
            return new Plane().setFromNormalAndCoplanarPoint(plane.normal.clone().cross(side).normalize(), point)
        })
        const triangle = points.map((position, i) => ({position, uv: new Vector2().fromArray(mesh.uv, 2 * indices[i])}))
        let polygons = [triangle]
        for (const other of this.candidates({plane, bounds, edges})) {
            if (Math.abs(plane.normal.dot(other.plane.normal)) < .99999 ||
                points.some(p => Math.abs(other.plane.distanceToPoint(p)) > tolerance)) continue
            polygons = polygons.flatMap(polygon => subtract(polygon, other))
            if (!polygons.length) break
        }
        if (polygons[0] !== triangle) this.clipped++
        for (const polygon of polygons) {
            for (let i = 2; i < polygon.length; i++) {
                const face = [polygon[0], polygon[i - 1], polygon[i]]
                if (area(face) < 1e-9) continue
                for (const {position, uv} of face) vertices.push(position.x, position.y, position.z, uv.x, uv.y, layer)
            }
        }
    }
}
