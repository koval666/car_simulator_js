import * as T from 'three'
import type { Pose } from './poses'
import type { Frame } from '../audio/signals'
import type { OpponentPose } from '../multiplayer/types'
import type { bodyGeometry } from '../vehicle/bodyGeometry'
import { smokeStrength } from '../vehicle/tireSmoke'

const lifetime = 1.15
const rate = 18
const bankSize = 4 * Math.ceil(lifetime * rate)
const capacity = 2 * bankSize
const onsetDelay = .15

class WheelSmoke {
    private duration = new Float32Array(4)
    private emission = new Float32Array(4)

    reset() {
        this.duration.fill(0)
        this.emission.fill(0)
    }

    shouldEmit(i: number, strength: number, elapsed: number, frequency: number) {
        if (strength <= 0) {
            this.duration[i] = this.emission[i] = 0
            return false
        }
        this.duration[i] += elapsed
        if (this.duration[i] < onsetDelay) return false
        this.emission[i] += elapsed * frequency * (.25 + .75 * strength)
        if (this.emission[i] < 1) return false
        this.emission[i]--
        return true
    }
}

function smokeTexture() {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 64
    const ctx = canvas.getContext('2d')!
    for (let i = 0; i < 32; i++) {
        const angle = i * 2.4
        const offset = 15 * Math.sqrt(i / 32)
        const x = 32 + Math.cos(angle) * offset
        const y = 32 + Math.sin(angle) * offset
        const cloud = ctx.createRadialGradient(x, y, 0, x, y, 16)
        cloud.addColorStop(0, 'rgba(255,255,255,.34)')
        cloud.addColorStop(1, 'rgba(255,255,255,0)')
        ctx.fillStyle = cloud
        ctx.fillRect(x - 16, y - 16, 32, 32)
    }
    return new T.CanvasTexture(canvas)
}

export function createTireSmoke() {
    const geometry = new T.InstancedBufferGeometry()
    const quad = new T.PlaneGeometry()
    geometry.setIndex(quad.index)
    geometry.setAttribute('position', quad.attributes.position)
    geometry.setAttribute('uv', quad.attributes.uv)
    const origins = new T.InstancedBufferAttribute(new Float32Array(capacity * 4), 4)
    const strengths = new T.InstancedBufferAttribute(new Float32Array(capacity), 1)
    geometry.setAttribute('originTime', origins.setUsage(T.DynamicDrawUsage))
    geometry.setAttribute('strength', strengths.setUsage(T.DynamicDrawUsage))

    const time = { value: 0 }
    const material = new T.ShaderMaterial({
        transparent: true, depthWrite: false,
        uniforms: { time, cloud: { value: smokeTexture() } },
        vertexShader: `
            uniform float time;
            attribute vec4 originTime;
            attribute float strength;
            varying vec2 cloudUv;
            varying float opacity;
            varying float height;
            void main() {
                float age = (time - originTime.w) / ${lifetime};
                float angle = float(gl_InstanceID) * 2.4 + age;
                vec2 drift = vec2(cos(angle), sin(angle));
                vec3 center = originTime.xyz;
                center.xz += drift * age * .48;
                center.y += .14 + age * .95;
                vec4 view = modelViewMatrix * vec4(center, 1.);
                float density = smoothstep(.15, .9, strength);
                float fade = 1. - smoothstep(.0, 1., age);
                opacity = strength * mix(.48, 1., density) * fade
                    * smoothstep(.6, 3., -view.z) * (1. - smoothstep(45., 75., -view.z));
                vec2 offset = position.xy * (.64 + .38 * density + 2.1 * age);
                height = center.y - originTime.y + dot(viewMatrix[1].xy, offset);
                view.xy += offset;
                cloudUv = mat2(drift.x, drift.y, -drift.y, drift.x) * (uv - .5) + .5;
                gl_Position = age >= 1. || opacity < .005 ? vec4(2.,2.,2.,1.) : projectionMatrix * view;
            }`,
        fragmentShader: `
            uniform sampler2D cloud;
            varying vec2 cloudUv;
            varying float opacity;
            varying float height;
            void main() {
                float alpha = opacity * texture2D(cloud, cloudUv).a * smoothstep(0., .16, height);
                gl_FragColor = vec4(.83, .85, .87, alpha);
            }`
    })
    const mesh = new T.Mesh(geometry, material)
    mesh.frustumCulled = false
    mesh.visible = false
    const local = new WheelSmoke()
    const opponents: { generation: number, smoke: WheelSmoke }[] = []
    const origin = new T.Vector3()
    let next = 0
    let nextRemote = 0
    let lastEmission = -Infinity
    geometry.instanceCount = 0

    function reset() {
        local.reset()
        opponents.length = 0
        strengths.array.fill(0)
        nextRemote = next = geometry.instanceCount = time.value = 0
        lastEmission = -Infinity
        mesh.visible = false
    }

    function emit(index: number, x: number, y: number, z: number, strength: number) {
        origins.setXYZW(index, x, y, z, time.value)
        strengths.setX(index, strength)
        geometry.instanceCount = Math.max(geometry.instanceCount, index + 1)
        if (lastEmission !== time.value) {
            origins.needsUpdate = strengths.needsUpdate = true
            mesh.visible = true
            lastEmission = time.value
        }
    }

    function updateOpponent(index: number,
        pose: OpponentPose | undefined,
        opponent: { car: T.Object3D, hubs: ReturnType<typeof bodyGeometry>['hubs'] },
        camera: T.Camera,
        elapsed: number) {

        const { car, hubs } = opponent
        const distance = camera.position.distanceToSquared(car.position)
        if (!pose?.wheels || !car.visible || distance >= 75 ** 2) {
            opponents[index]?.smoke.reset()
            return
        }
        const state = opponents[index] ??= { generation: pose.generation, smoke: new WheelSmoke() }
        if (state.generation !== pose.generation) {
            state.smoke.reset()
            state.generation = pose.generation
        }
        const frequency = distance < 25 ** 2 ? rate : distance < 45 ** 2 ? rate / 2 : rate / 4
        for (let i = 0; i < hubs.length; i++) {
            const strength = pose.wheels[i].smoke
            if (!state.smoke.shouldEmit(i, strength, elapsed, frequency)) continue
            const [x, , z] = hubs[i]
            origin.set(x, 0, z).applyQuaternion(car.quaternion).add(car.position)
            emit(bankSize + nextRemote, origin.x, origin.y, origin.z, strength * pose.alpha)
            nextRemote = (nextRemote + 1) % bankSize
        }
    }

    function update(seconds: number, pose: Pose, frame?: Frame) {
        const elapsed = Math.min(seconds - time.value, 1 / rate)
        if (elapsed <= 0) return
        time.value = seconds
        if (mesh.visible && seconds - lastEmission >= lifetime) {
            mesh.visible = false
            nextRemote = next = geometry.instanceCount = 0
        }
        if (!frame) {
            local.reset()
            return
        }

        for (let i = 0; i < pose.wheels.length; i++) {
            const wheel = pose.wheels[i]
            const signal = frame.wheels[i]
            const power = signal.slip - signal.looseSlip - signal.roughSlip
            const strength = signal.contact ? smokeStrength(wheel.load, power) : 0
            if (!local.shouldEmit(i, strength, elapsed, rate)) continue
            emit(next, wheel.pressureX, wheel.pressureY, wheel.pressureZ, strength)
            next = (next + 1) % bankSize
        }
    }

    return { mesh, update, updateOpponent, reset }
}
