import { Vector3 } from 'three'
import { courseCenters, LapComparison } from './lapComparison'
import { LapRecord } from './lapRecord'
import type { Course } from './lapTimer'
import type { Pose } from './poses'
import type { Display, TrackStart } from './simulationProtocol'

const map = document.getElementById('circuit-map')!
const arrow = document.getElementById('map-car')!
const delta = document.getElementById('lap-delta')!
const enabled = document.querySelector<HTMLInputElement>('#lap-ghost')!
const direction = new Vector3()
const preference = 'timeAttack.ghost'

try {
    enabled.checked = localStorage.getItem(preference) !== 'off'
} catch {
    enabled.checked = true
}
enabled.onchange = () => {
    try {
        localStorage.setItem(preference, enabled.checked ? 'on' : 'off')
    } catch {
        return
    }
}

function drawMap(course: Course) {
    const points = courseCenters(course)
    const xs = points.map(p => p.x), zs = points.map(p => p.z)
    const left = Math.min(...xs), top = Math.min(...zs)
    const width = Math.max(...xs) - left, height = Math.max(...zs) - top
    const scale = Math.max(width, height) / 150
    const pad = 14 * scale
    map.querySelector('svg')!.setAttribute('viewBox', [left - pad, top - pad, width + pad * 2, height + pad * 2].join(' '))
    document.getElementById('map-route')!.setAttribute('d', 'M' + points.map(p => p.x + ' ' + p.z).join('L') + 'Z')
    const marks = map.querySelectorAll('circle')
    course.gates.forEach(([x, z, u, v], i) => {
        marks[i].setAttribute('cx', String((x + u) / 2))
        marks[i].setAttribute('cy', String((z + v) / 2))
        marks[i].setAttribute('r', String(scale * (i ? 3.6 : 5)))
    })
    return scale
}

export class TimeAttack {
    private record?: LapRecord
    private course?: Course
    private comparison?: LapComparison
    private scale = 1

    start(track?: { start: TrackStart, geometry: { course: Course } }) {
        map.hidden = !track
        this.comparison = undefined
        this.record = undefined
        this.course = track?.geometry.course
        if (!track) return
        this.scale = drawMap(track.geometry.course)
        this.record = new LapRecord(track.start)
        if (this.record.samples) this.comparison = new LapComparison(track.geometry.course, this.record.samples)
    }

    accept(samples: Display['completedLap']) {
        if (samples && this.course && this.record?.improve(samples)) {
            this.comparison = new LapComparison(this.course, samples)
        }
    }

    get personalBest() { return this.record?.time }
    get temporary() { return this.record?.samples && !this.record.saved }

    update(pose: Pose,
        timing: Display['timing'],
        velocity: number[],
        interpolationDelay: number) {

        if (!timing) return
        const { x, z } = pose.position
        direction.set(0, 0, -1).applyQuaternion(pose.orientation)
        const angle = Math.atan2(direction.x, -direction.z) * 180 / Math.PI
        arrow.setAttribute('transform', `translate(${x} ${z}) rotate(${angle}) scale(${this.scale})`)

        const time = timing.current - interpolationDelay
        const reference = timing.lap && !timing.invalid && time >= 0 ? this.comparison : undefined
        const difference = reference?.delta(time, pose, velocity, timing.sectors.length === 2)
        const ms = difference === undefined ? undefined : Math.round(difference * 1000)
        delta.textContent = ms === undefined ? 'Δ ––.–––' : 'Δ ' + (ms > 0 ? '+' : '') + (ms / 1000).toFixed(3)
        delta.className = !ms ? '' : ms < 0 ? 'ahead' : 'behind'
        if (enabled.checked && difference !== undefined) return reference?.pose(time)
    }
}
