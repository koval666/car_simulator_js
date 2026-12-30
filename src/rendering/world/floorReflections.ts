import * as T from 'three'
import type { CeilingLights } from '../../world/tracks/trackPackage'

const size = 512
const margin = 5
const acrossSpread = .94

export function createFloorReflections({ height, segments, timingBoard }: CeilingLights) {
    const sources = timingBoard ? [...segments, timingBoard] : segments
    const bounds = new T.Box2()
    for (const [x, z, endX, endZ] of sources) {
        bounds.expandByPoint(new T.Vector2(x, z))
        bounds.expandByPoint(new T.Vector2(endX, endZ))
    }
    bounds.expandByScalar(margin)
    const span = bounds.getSize(new T.Vector2())
    const pixels = new Uint8Array(size * size * 2)
    const column = (x: number) => Math.floor((x - bounds.min.x) * size / span.x)
    const row = (z: number) => Math.floor((z - bounds.min.y) * size / span.y)
    for (const source of sources) {
        const [x, z, endX, endZ] = source
        const channel = source === timingBoard ? 1 : 0
        const length = Math.hypot(endX - x, endZ - z)
        const dx = (endX - x) / length, dz = (endZ - z) / length
        const spread = .7 + length * .5
        const centerX = (x + endX) / 2, centerZ = (z + endZ) / 2
        const radiusX = 3.2 * Math.hypot(dx * spread, dz * acrossSpread)
        const radiusZ = 3.2 * Math.hypot(dz * spread, dx * acrossSpread)
        const left = Math.max(0, column(centerX - radiusX))
        const right = Math.min(size - 1, column(centerX + radiusX))
        const top = Math.max(0, row(centerZ - radiusZ))
        const bottom = Math.min(size - 1, row(centerZ + radiusZ))
        for (let j = top; j <= bottom; j++) {
            const v = bounds.min.y + (j + .5) * span.y / size - centerZ
            for (let i = left; i <= right; i++) {
                const u = bounds.min.x + (i + .5) * span.x / size - centerX
                const along = (u * dx + v * dz) / spread
                const across = (v * dx - u * dz) / acrossSpread
                const light = Math.exp(-1.15 * (along * along + across * across))
                const index = (j * size + i) * 2 + channel
                pixels[index] += Math.round((255 - pixels[index]) * light)
            }
        }
    }

    const mask = new T.DataTexture(pixels, size, size, T.RGFormat)
    mask.generateMipmaps = true
    mask.minFilter = T.LinearMipmapLinearFilter
    mask.magFilter = T.LinearFilter
    mask.needsUpdate = true

    const board = new T.Vector4()
    if (timingBoard) {
        const [x, z, endX, endZ] = timingBoard
        const length = Math.hypot(endX - x, endZ - z)
        board.set((x + endX) / 2, (z + endZ) / 2, (endX - x) / length, (endZ - z) / length)
    }

    function apply(shader: T.WebGLProgramParametersWithUniforms) {
        shader.uniforms.boardAxis = { value: board }
        shader.uniforms.lampMask = { value: mask }
        shader.uniforms.lampHeight = { value: height }
        shader.uniforms.lampBounds = { value: new T.Vector4(bounds.min.x, bounds.min.y, 1 / span.x, 1 / span.y) }
        shader.vertexShader = 'varying vec3 floorPosition;\n' + shader.vertexShader.replace(
            '#include <begin_vertex>', '#include <begin_vertex>\nfloorPosition = position;')
        shader.fragmentShader = `
            varying vec3 floorPosition;
            uniform sampler2D lampMask;
            uniform float lampHeight;
            uniform vec4 lampBounds;
            uniform vec4 boardAxis;
        ` + shader.fragmentShader.replace('#include <opaque_fragment>', `
            outgoingLight *= 0.38;
            if (!isOrthographic && cameraPosition.y < lampHeight) {
                vec3 ray = floorPosition - cameraPosition;
                float rise = max(-ray.y, 0.12);
                vec2 hit = floorPosition.xz + ray.xz * ((lampHeight - floorPosition.y) / rise);
                hit += (stone.rg - 0.27) * 0.48;
                vec2 uv = (hit - lampBounds.xy) * lampBounds.zw;
                vec2 blur = ray.xz * inversesqrt(dot(ray, ray)) * lampBounds.zw * 0.92;
                vec2 light = texture2D(lampMask, uv).rg * 0.28;
                light += (texture2D(lampMask, uv - blur).rg + texture2D(lampMask, uv + blur).rg) * 0.23;
                light += (texture2D(lampMask, uv - 2.0 * blur).rg + texture2D(lampMask, uv + 2.0 * blur).rg) * 0.13;
                float lateral = abs(dot(floorPosition.xz - boardAxis.xy, boardAxis.zw));
                light.g *= 1.0 - smoothstep(2.4, 3.2, lateral);
                float gloss = clamp(1.5 - roughnessFactor, 0.4, 1.0);
                outgoingLight += (vec3(0.24, 0.27, 0.31) * light.r + vec3(0.31, 0.005, 0.005) * light.g) * gloss;
            }
            #include <opaque_fragment>
        `)
    }
    return { apply, dispose: () => mask.dispose() }
}
