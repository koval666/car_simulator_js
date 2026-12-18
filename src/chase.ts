import { Box3, Ray, MathUtils, Vector3 } from 'three'
import { bounds, storeBox } from './parking'

const initialDistance = 6.8
const minimumDistance = 4.6
const initialPitch = .42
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
        desiredDistance = MathUtils.clamp(desiredDistance * scale, minimumDistance, 14)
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
        pitch = MathUtils.clamp(pitch + (event.clientY - previous.clientY) * 2 / canvas.clientHeight, -.26, .95)
    })

    function release(event: PointerEvent) {
        const index = pointers.findIndex(pointer => pointer.pointerId === event.pointerId)
        if (index >= 0) pointers.splice(index, 1)
    }
    canvas.addEventListener('pointerup', release)
    canvas.addEventListener('pointercancel', release)
    canvas.addEventListener('lostpointercapture', release)

    function reset(active: boolean) {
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
        forward: Vector3,
        parking: boolean) {

        const now = performance.now()
        distance = MathUtils.damp(distance, desiredDistance, 14, (now - previousTime) / 1000)
        previousTime = now

        back.set(-forward.x,0,-forward.z).applyAxisAngle(up,yaw)
        const radius = distance * Math.cos(initialPitch + pitch)
        let reach = radius
        if (parking) {
            if (ray.set(target,back).intersectBox(store,hit)) reach = Math.min(reach, hit.distanceTo(target))
            reach = Math.max(.4, Math.min(reach,
                (bounds - clearance - Math.sign(back.x) * target.x) / Math.abs(back.x),
                (bounds - clearance - Math.sign(back.z) * target.z) / Math.abs(back.z)))
        }

        eye.copy(target).addScaledVector(back,reach)
        eye.y += Math.sqrt(distance * distance - reach * reach)

        const lookAhead = MathUtils.smoothstep(distance, minimumDistance, initialDistance)
        const horizon = MathUtils.smoothstep(reach / distance, .4, Math.cos(initialPitch))
        target.addScaledVector(back, -1.4 * horizon * lookAhead)
        target.y -= .56 * (1 - lookAhead)
    }
    return { position, reset }
}

const up = new Vector3(0,1,0)
