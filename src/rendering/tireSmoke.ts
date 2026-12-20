import * as T from 'three'
import type { Pose } from './poses'
import type { Frame } from '../audio/signals'

const lifetime = 1.15
const rate = 18
const capacity = 4 * Math.ceil(lifetime * rate)
const onsetPowerPerNewton = 4.5
const maxFullPower = 40000
const onsetDelay = .15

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
    const emission = new Float32Array(4)
    const slipDuration = new Float32Array(4)
    let next = 0
    let lastEmission = -Infinity
    geometry.instanceCount = 0

    function reset() {
        emission.fill(0)
        slipDuration.fill(0)
        next = geometry.instanceCount = time.value = 0
        lastEmission = -Infinity
        mesh.visible = false
    }

    function update(seconds: number, pose: Pose, frame?: Frame) {
        const elapsed = Math.min(seconds - time.value, 1 / rate)
        if (elapsed <= 0) return
        time.value = seconds
        if (mesh.visible && seconds - lastEmission >= lifetime) {
            mesh.visible = false
            next = geometry.instanceCount = 0
        }
        if (!frame) {
            slipDuration.fill(0)
            emission.fill(0)
            return
        }

        for (let i = 0; i < pose.wheels.length; i++) {
            const wheel = pose.wheels[i]
            const signal = frame.wheels[i]
            const power = signal.slip - signal.looseSlip - signal.roughSlip
            const onsetPower = T.MathUtils.clamp(wheel.load * onsetPowerPerNewton, 10000, 23000)
            if (!signal.contact || wheel.load <= 0 || power <= onsetPower) {
                slipDuration[i] = 0
                emission[i] = 0
                continue
            }
            slipDuration[i] += elapsed
            if (slipDuration[i] < onsetDelay) continue

            const fullPower = Math.min(maxFullPower, 2 * onsetPower)
            const strength = Math.min(1, (power - onsetPower) / (fullPower - onsetPower))
            emission[i] += elapsed * rate * (.25 + .75 * strength)
            if (emission[i] < 1) continue
            emission[i]--
            origins.setXYZW(next, wheel.pressureX, wheel.pressureY, wheel.pressureZ, seconds)
            strengths.setX(next, strength)
            geometry.instanceCount = Math.max(geometry.instanceCount, next + 1)
            next = (next + 1) % capacity
            lastEmission = seconds
        }
        if (lastEmission === seconds) {
            origins.needsUpdate = strengths.needsUpdate = true
            mesh.visible = true
        }
    }

    return { mesh, update, reset }
}
