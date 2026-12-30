import { Box3, Ray, MathUtils, Quaternion, Vector3 } from 'three'
import type { ChaseStep } from '../simulation/simulationProtocol'
import { bounds, storeBox } from '../world/parking/parking'
import { historySteps } from './poses'

const fullLookAheadDistance = 6.8
const initialDistance = 5.85
const minimumDistance = 4.6
const maximumDistance = 14
const initialPitch = .195
const clearance = .3

function spread(first: PointerEvent, second: PointerEvent) {
    return Math.max(12, Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY))
}

export function createChase(canvas: HTMLCanvasElement) {
    let enabled = true
    let yaw = 0
    let pitch = 0
    let desiredDistance = initialDistance
    let distance = initialDistance
    let previousTime = performance.now()
    const pointers: PointerEvent[] = []

    function zoom(scale: number) {
        desiredDistance = MathUtils.clamp(desiredDistance * scale, minimumDistance, maximumDistance)
    }

    canvas.addEventListener('wheel', event => {
        if (!enabled || !event.deltaY) return
        event.preventDefault()
        const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16
            : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? canvas.clientHeight : 1
        zoom(Math.exp(event.deltaY * unit * .0015))
    }, { passive: false })

    canvas.addEventListener('pointerdown', event => {
        if (!enabled || event.button !== 0 || pointers.length === 2) return
        if (pointers.length && (event.pointerType !== 'touch' || pointers[0].pointerType !== 'touch')) return

        canvas.setPointerCapture(event.pointerId)
        pointers.push(event)
    })

    canvas.addEventListener('pointermove', event => {
        const index = pointers.findIndex(pointer => pointer.pointerId === event.pointerId)
        if (index < 0) return

        const previous = pointers[index]
        pointers[index] = event
        if (pointers.length === 2) {
            const other = pointers[1 - index]
            zoom(spread(previous, other) / spread(event, other))
            return
        }

        yaw -= (event.clientX - previous.clientX) * 2 * Math.PI / canvas.clientWidth
        pitch = MathUtils.clamp(pitch + (event.clientY - previous.clientY) * 2 / canvas.clientHeight, .09 - initialPitch, .95)
    })

    function release(event: PointerEvent) {
        const index = pointers.findIndex(pointer => pointer.pointerId === event.pointerId)
        if (index >= 0) pointers.splice(index, 1)
    }
    canvas.addEventListener('pointerup', release)
    canvas.addEventListener('pointercancel', release)
    canvas.addEventListener('lostpointercapture', release)

    const forward = new Vector3()
    const current = { spanSteps: 0, heading: 0, height: 0, offset: 0 }
    const history = Array.from({ length: historySteps + 1 }, () => ({ ...current }))
    let cursor = 0
    let count = 0

    function resetMotion() {
        count = 0
    }

    const orientation = new Quaternion()
    const velocity = new Vector3()

    function step(data: ChaseStep, stepSeconds: number) {
        if (!enabled) return
        const { acceleration, height, spanSteps } = data
        const dt = spanSteps * stepSeconds
        current.spanSteps = spanSteps
        orientation.fromArray(data.orientation)
        velocity.fromArray(data.velocity)
        forward.set(0,0,-1).applyQuaternion(orientation).setY(0).normalize()
        const heading = Math.atan2(-forward.x, -forward.z)
        if (!count) {
            current.heading = heading
            current.height = height
            current.offset = 0
            Object.assign(history[cursor], current)
            count = 1
        }

        const speed = forward.dot(velocity)
        const lateral = forward.z * velocity.x - forward.x * velocity.z
        const slip = Math.atan2(lateral, Math.max(1, speed))
        const turn = MathUtils.clamp(slip, -.65, .65) * MathUtils.smoothstep(speed, 1, 6)
        const delta = heading + turn - current.heading
        const shortest = Math.atan2(Math.sin(delta), Math.cos(delta))
        current.heading += MathUtils.damp(0, shortest, 12, dt)

        const offset = MathUtils.clamp(acceleration * .05, -.35, .35) * MathUtils.smoothstep(Math.abs(speed), 0, 2)
        current.offset = MathUtils.damp(current.offset, offset, 6, dt)
        current.height = MathUtils.damp(current.height, height, 8, dt)
        cursor = (cursor + 1) % history.length
        Object.assign(history[cursor], current)
        count = Math.min(count + 1, history.length)
    }

    function reset(active: boolean) {
        resetMotion()
        enabled = active
        yaw = pitch = 0
        distance = desiredDistance = initialDistance
        previousTime = performance.now()
        for (const pointer of pointers) {
            if (canvas.hasPointerCapture(pointer.pointerId)) canvas.releasePointerCapture(pointer.pointerId)
        }
        pointers.length = 0
    }

    const store = new Box3(new Vector3(storeBox.minX,-1,storeBox.minZ),
        new Vector3(storeBox.maxX,10,storeBox.maxZ)).expandByScalar(clearance)
    const ray = new Ray()
    const hit = new Vector3()
    const back = new Vector3()

    function position(eye: Vector3,
        target: Vector3,
        displayForward: Vector3,
        parking: boolean,
        stepsAgo: number) {

        const now = performance.now()
        distance = MathUtils.damp(distance, desiredDistance, 14, (now - previousTime) / 1000)
        previousTime = now

        let to = history[cursor]
        let from = to
        let alpha = 1
        for (let i = 1; i < count && stepsAgo > 0; i++) {
            from = history[(cursor + history.length - i) % history.length]
            if (stepsAgo < to.spanSteps) {
                alpha = 1 - stepsAgo / to.spanSteps
                break
            }
            stepsAgo -= to.spanSteps
            to = from
        }

        const heading = count ? MathUtils.lerp(from.heading, to.heading, alpha)
            : Math.atan2(-displayForward.x, -displayForward.z)
        const offset = count ? MathUtils.lerp(from.offset, to.offset, alpha) : 0
        const range = MathUtils.clamp(distance + offset, minimumDistance, maximumDistance)
        if (count) target.y = MathUtils.lerp(from.height, to.height, alpha)
        target.y += .56
        back.set(Math.sin(heading + yaw), 0, Math.cos(heading + yaw))
        const radius = range * Math.cos(initialPitch + pitch)
        let reach = radius
        if (parking) {
            if (ray.set(target,back).intersectBox(store,hit)) reach = Math.min(reach, hit.distanceTo(target))
            reach = Math.max(.4, Math.min(reach,
                (bounds - clearance - Math.sign(back.x) * target.x) / Math.abs(back.x),
                (bounds - clearance - Math.sign(back.z) * target.z) / Math.abs(back.z)))
        }

        eye.copy(target).addScaledVector(back,reach)
        eye.y += Math.sqrt(range * range - reach * reach)

        const lookAhead = MathUtils.smoothstep(distance, minimumDistance, fullLookAheadDistance)
        const horizon = MathUtils.smoothstep(reach / range, .4, Math.cos(initialPitch))
        target.addScaledVector(back, -1.4 * horizon * lookAhead)
        target.y -= .56 * (1 - lookAhead)
    }
    return { position, reset, step, resetMotion }
}
