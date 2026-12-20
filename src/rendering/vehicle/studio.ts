import * as T from 'three'
import { createPaddock } from './paddock'

export function setupPaddockLighting(renderer: T.WebGLRenderer, scene: T.Scene) {
    const sky = new T.Color(0x69bafa)
    const haze = new T.Color(0xc5e2ff)
    const background = sky.clone().multiplyScalar(3)
    const fog = new T.FogExp2(haze, .0035)
    scene.background = background
    scene.fog = fog
    const sun = new T.DirectionalLight(0xffe7be, 3.2)
    sun.position.set(-12, 18, -6)
    sun.castShadow = true
    sun.shadow.mapSize.set(1024, 1024)
    Object.assign(sun.shadow.camera, { left: -5, right: 5, top: 5, bottom: -5, near: 10, far: 34 })
    sun.shadow.camera.updateProjectionMatrix()
    sun.shadow.normalBias = .012
    sun.shadow.bias = -.0003
    sun.shadow.autoUpdate = false
    sun.shadow.needsUpdate = true
    const daylight = new T.HemisphereLight(0xe6f5ff, 0xb1a69b, 1.95)
    scene.add(createPaddock(), sun, daylight)

    const generator = new T.PMREMGenerator(renderer)
    scene.environment = generator.fromScene(scene, .015, .1, 100, {
        size: 256, position: new T.Vector3(0, .95, 0)
    }).texture
    generator.dispose()

    return function illuminate(light: number) {
        background.copy(sky).multiplyScalar(light)
        fog.color.copy(haze).multiplyScalar(light)
        scene.environmentIntensity = .14 + .86 * light
        sun.intensity = 3.2 * light
        daylight.intensity = 1.95 * light
    }
}
