import { MathUtils, Vector3 } from 'three'
import type { OpponentPose } from '../multiplayer/types'
import type { Pose } from '../rendering/poses'
import { courseMap } from '../timing/courseMap'
import { bounds, storeBox } from '../world/parking/parking'
import type { Course } from '../world/tracks/course'

type Point = { x: number, z: number }
const markerRadius = 8
const spacing = 2 * markerRadius

function parkedMarker(pose: Point, player: Point, placed: Point[], box: DOMRect, scale: number) {
    const dx = (pose.x - player.x) / scale
    const dz = (pose.z - player.z) / scale
    const distance = Math.hypot(dx, dz)
    const stretch = distance > 0 ? Math.max(1, 19 / distance) : 1
    const margin = markerRadius * scale
    for (let ring = 0; ring <= 5; ring++) {
        const count = Math.max(1, 6 * ring)
        for (let i = 0; i < count; i++) {
            const angle = i * 2 * Math.PI / count
            const x = dx * stretch + ring * spacing * Math.cos(angle)
            const z = dz * stretch + ring * spacing * Math.sin(angle)
            if (x * x + z * z < 18 ** 2) continue
            const cx = player.x + x * scale
            const cz = player.z + z * scale
            if (cx < box.x + margin || cx > box.x + box.width - margin ||
                cz < box.y + margin || cz > box.y + box.height - margin) continue
            if (placed.some(p => (p.x - x) ** 2 + (p.z - z) ** 2 < spacing ** 2 - .01)) continue
            placed.push({ x, z })
            return { x: cx, z: cz }
        }
    }
    return pose
}

function parkingMap() {
    const { minX, maxX, maxZ } = storeBox
    const scale = 2 * bounds / 150
    const edge = bounds + 14 * scale
    const path = `M${-bounds} ${-bounds}H${minX}V${maxZ}H${maxX}V${-bounds}H${bounds}V${bounds}H${-bounds}Z`
    return { scale, path, viewBox: [-edge, -edge, edge * 2, edge * 2].join(' ') }
}

export function createCircuitMap() {
    const map = document.getElementById('circuit-map')!
    const svg = map.querySelector('svg')!
    const route = document.getElementById('map-route')!
    const pitLane = document.getElementById('map-pit-lane')!
    const gates = svg.querySelectorAll('#map-gates line')
    const layer = document.getElementById('map-opponents')!
    const arrow = document.getElementById('map-car')!
    const direction = new Vector3()
    const placed: Point[] = []
    let scale = 1
    let nextUpdate = 0

    function start(course: Course | 'parking' | undefined, timed: boolean) {
        layer.replaceChildren()
        nextUpdate = 0
        map.hidden = !course
        if (!course) return

        const outline = course === 'parking' ? parkingMap() : courseMap(course)
        scale = outline.scale
        svg.setAttribute('viewBox', outline.viewBox)
        route.setAttribute('d', outline.path)
        pitLane.setAttribute('points', course === 'parking' ? '' : course.pitLane?.join(' ') ?? '')
        gates.forEach((mark, i) => {
            const gate = timed && course !== 'parking' ? course.gates[i] : undefined
            mark.setAttribute('display', gate ? 'inline' : 'none')
            if (!gate) return
            const [x, z, u, v] = gate
            const angle = Math.atan2(v - z, u - x) * 180 / Math.PI
            mark.setAttribute('transform', `translate(${(x + u) / 2} ${(z + v) / 2}) rotate(${angle}) scale(${scale})`)
        })
    }

    function update(pose: Pose, speed: number, opponents: (OpponentPose | undefined)[], time: number) {
        if (map.hidden) return
        const { x, z } = pose.position
        direction.set(0, 0, -1).applyQuaternion(pose.orientation)
        const angle = Math.atan2(direction.x, -direction.z) * 180 / Math.PI
        arrow.setAttribute('transform', `translate(${x} ${z}) rotate(${angle}) scale(${scale})`)

        if (time < nextUpdate) return
        nextUpdate = time + 50
        placed.length = 0
        let count = 0
        for (const opponent of opponents) {
            if (!opponent) continue
            let mark = layer.children.item(count++)
            if (!mark) {
                mark = document.createElementNS('http://www.w3.org/2000/svg', 'path')
                mark.setAttribute('d', 'M0 -8L6 6L0 3L-6 6Z')
                layer.append(mark)
            }
            let { x, z } = opponent
            const motion = Math.max(Math.abs(speed), Math.abs(opponent.speed))
            if (motion < 2) {
                const parked = parkedMarker(opponent, pose.position, placed, svg.viewBox.baseVal, scale)
                const weight = 1 - MathUtils.smoothstep(motion, .1, 2)
                x += (parked.x - x) * weight
                z += (parked.z - z) * weight
            }
            mark.setAttribute('transform', `translate(${x} ${z}) rotate(${-opponent.yaw * 180 / Math.PI}) scale(${scale})`)
        }
        while (layer.childElementCount > count) layer.lastElementChild!.remove()
    }

    return { start, update }
}
