import { Box3, Triangle, Vector3 } from 'three'
import { optimize } from './geometry.mjs'

const distant = {fraction: .1, error: .003, flags: [], normalWeight: .3}
const far = {fraction: .025, error: .012, flags: [], normalWeight: .3}
const conservative = {fraction: .35, error: .001, flags: ['LockBorder'], normalWeight: .3}
const simplifications = {exterior: [], distant: [distant, conservative], far: [far, distant, conservative]}
const cos15 = Math.cos(15 * Math.PI / 180)
const cos45 = Math.cos(45 * Math.PI / 180)
const projectionEpsilonSq = 1e-16

function panelFaces({positions, normals, indices}) {
    const vertices = Array.from({length: positions.length / 3}, (_, i) =>
        new Vector3().fromArray(positions, i * 3))
    const directions = vertices.map((_, i) => new Vector3().fromArray(normals, i * 4))
    const faces = []
    for (let i = 0; i < indices.length; i += 3) {
        const a = indices[i], b = indices[i + 1], c = indices[i + 2]
        const triangle = new Triangle(vertices[a], vertices[b], vertices[c])
        faces.push({
            triangle,
            normals: [directions[a], directions[b], directions[c]],
            center: triangle.getMidpoint(new Vector3()),
            normal: triangle.getNormal(new Vector3()),
            area: triangle.getArea(),
        })
    }
    return faces
}

function surfaceTree(faces) {
    const bounds = new Box3()
    for (const {triangle: {a, b, c}} of faces) {
        bounds.expandByPoint(a).expandByPoint(b).expandByPoint(c)
    }
    if (faces.length <= 8) return {bounds, faces}

    const {x, y, z} = bounds.getSize(new Vector3())
    const axis = x >= y && x >= z ? 'x' : y >= z ? 'y' : 'z'
    faces.sort((a, b) => a.center[axis] - b.center[axis])
    const middle = faces.length >> 1
    return {bounds, left: surfaceTree(faces.slice(0, middle)), right: surfaceTree(faces.slice(middle))}
}

function nearestFace(tree, point, normal, closest) {
    const projection = new Vector3()
    let best
    let distance = Infinity

    function visit(node) {
        if (node.faces) {
            for (const face of node.faces) {
                if (!face.area) continue
                face.triangle.closestPointToPoint(point, projection)
                const d = projection.distanceToSquared(point)
                if (d > distance + projectionEpsilonSq) continue
                // У двусторонней панели обе грани могут иметь одну и ту же проекцию.
                if (Math.abs(d - distance) <= projectionEpsilonSq
                    && face.normal.dot(normal) <= best.normal.dot(normal)) continue
                closest.copy(projection)
                best = face
                distance = d
            }
            return
        }
        const {left, right} = node
        const a = left.bounds.clampPoint(point, projection).distanceToSquared(point)
        const b = right.bounds.clampPoint(point, projection).distanceToSquared(point)
        if (Math.min(a, b) <= distance + projectionEpsilonSq) visit(a <= b ? left : right)
        if (Math.max(a, b) <= distance + projectionEpsilonSq) visit(a <= b ? right : left)
    }

    visit(tree)
    return best
}

function interpolatedNormal(face, point, result) {
    face.triangle.getInterpolation(point, ...face.normals, result)
    return result.normalize()
}

function panelReference(geometry) {
    const faces = panelFaces(geometry)
    const area = faces.reduce((sum, face) => sum + face.area, 0)
    return {tree: surfaceTree(faces), area}
}

function comparePanel(reference, candidate, level) {
    const maxDistance = level === 'far' ? far.error : distant.error
    const point = new Vector3(), closest = new Vector3()
    const normal = new Vector3(), original = new Vector3()
    let area = 0, changed = 0, severe = 0, largest = 0
    let degenerate = 0, flipped = 0, displaced = 0
    for (const face of panelFaces(candidate)) {
        if (!face.area || face.normals.some(n => !n.lengthSq())) {
            degenerate++
            continue
        }
        area += face.area
        const {a, b, c} = face.triangle
        for (const corner of [a, b, c]) {
            point.lerpVectors(face.center, corner, .5)
            const source = nearestFace(reference.tree, point, face.normal, closest)
            if (!source) continue
            interpolatedNormal(face, point, normal)
            interpolatedNormal(source, closest, original)
            const dot = normal.dot(original)
            if (dot < cos15) changed += face.area / 3
            const reversed = face.normal.dot(source.normal) < 0 && face.normal.dot(normal) < 0
            const moved = point.distanceToSquared(closest) > maxDistance ** 2
            if (dot < cos45) severe += face.area / 3
            if (reversed) flipped += face.area / 3
            if (moved) displaced += face.area / 3
            if (dot < cos45 || reversed) largest = Math.max(largest, face.area / 3)
        }
    }
    const areaError = Math.abs(area - reference.area) / reference.area
    const changedRatio = changed / area
    const severeRatio = severe / area
    const flippedRatio = flipped / area
    const displacedRatio = displaced / area
    const scale = maxDistance / distant.error
    const accepted = !degenerate && areaError <= .01 * scale && changedRatio <= .01 * scale
        && Math.max(flippedRatio, displacedRatio, severeRatio) <= .001 * scale
        && largest <= .001 * scale
    return {accepted, degenerate, flippedRatio, displacedRatio, areaError, changedRatio, severeRatio, largest}
}

export function assessPanel(source, candidate, level = 'distant') {
    return comparePanel(panelReference(source), candidate, level)
}

export function optimizePanel(geometry, level) {
    const attempts = []
    const settings = simplifications[level]
    if (settings.length && geometry.indices.length > 300) {
        const reference = panelReference(geometry)
        for (const options of settings) {
            const candidate = optimize({...geometry, indices: geometry.indices.slice()}, options)
            const result = comparePanel(reference, candidate, level)
            const {fraction, error} = options
            attempts.push({fraction, error, triangles: candidate.indices.length / 3, ...result})
            if (result.accepted) return {geometry: candidate, attempts}
        }
    }
    const original = optimize({...geometry, indices: geometry.indices.slice()})
    attempts.push({fraction: 1, error: 0, triangles: original.indices.length / 3, accepted: true})
    return {geometry: original, attempts}
}
