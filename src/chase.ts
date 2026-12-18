import { Box3, Ray, MathUtils, Vector3 } from 'three'
import { bounds, storeBox } from './parking'

export function createChase(canvas: HTMLCanvasElement) {
    let enabled = true
    let yaw = 0
    let pitch = 0
    let pointer: number | undefined
    let x = 0
    let y = 0
    canvas.addEventListener('pointerdown', e => {
        if (!enabled || pointer !== undefined || e.button !== 0) return
        pointer = e.pointerId
        canvas.setPointerCapture(pointer)
        x = e.clientX
        y = e.clientY
    })
    canvas.addEventListener('pointermove', e => {
        if (pointer !== e.pointerId) return
        yaw -= (e.clientX-x) * 2 * Math.PI / canvas.clientWidth
        pitch = MathUtils.clamp(pitch + (e.clientY-y) * 2 / canvas.clientHeight, -.26, .95)
        x = e.clientX
        y = e.clientY
    })
    canvas.addEventListener('lostpointercapture', e => {
        if (pointer === e.pointerId) pointer = undefined
    })

    function reset(active: boolean) {
        enabled = active
        yaw = pitch = 0
        pointer = undefined
    }

    const store = new Box3(new Vector3(storeBox.minX,-1,storeBox.minZ),
        new Vector3(storeBox.maxX,10,storeBox.maxZ))
    const ray = new Ray()
    const hit = new Vector3()
    const back = new Vector3()
    function position(eye: Vector3, target: Vector3, forward: Vector3, parking: boolean) {
        const angle = .42 + pitch
        back.set(-forward.x,0,-forward.z).applyAxisAngle(up,yaw)
        const radius = 6.8 * Math.cos(angle)
        let distance = radius
        if (parking) {
            if (ray.set(target,back).intersectBox(store,hit)) distance = Math.min(distance, hit.distanceTo(target)-.3)
            distance = Math.max(.4, Math.min(distance,
                (bounds-.3-Math.sign(back.x)*target.x)/Math.abs(back.x),
                (bounds-.3-Math.sign(back.z)*target.z)/Math.abs(back.z)))
        }
        eye.copy(target).addScaledVector(back,distance)
        eye.y += Math.hypot(6.8*Math.sin(angle), 1.42*(radius-distance))
        target.addScaledVector(back,-1.4 * distance/radius)
    }
    return { position, reset }
}

const up = new Vector3(0,1,0)
