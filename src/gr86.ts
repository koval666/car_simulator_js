import * as T from 'three'
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js'
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'

declare const __GR86_PATH__: string

class ModelError extends Error {}

export function modelFailureReason(error: unknown) {
    if (error instanceof ModelError) return error.message
    if (error instanceof Error && 'response' in error && error.response instanceof Response) {
        return `Ошибка HTTP ${error.response.status}.`
    }
    return error instanceof TypeError ? 'Проверьте подключение к сети.' : 'Не удалось прочитать модель.'
}

function requireNode(parent: T.Object3D, name: string) {
    const node = parent.getObjectByName(name)
    if (!node || !node.children.length && !(node instanceof T.Mesh)) {
        throw new ModelError(`Нет узла ${name}.`)
    }
    return node
}

function cockpit(root: T.Object3D, detail: 'LR' | 'HR') {
    const cabin = requireNode(root, `COCKPIT_${detail}`)
    const rim = requireNode(cabin, `STEER_${detail}`)
    const straight = rim.quaternion.clone()
    function steer(angle: number) {
        rim.quaternion.copy(straight)
        rim.rotateZ(angle)
    }
    return { cabin, steer }
}

function createReflections(renderer: T.WebGLRenderer) {
    const room = new RoomEnvironment()
    const generator = new T.PMREMGenerator(renderer)
    const reflections = generator.fromScene(room, .04, .1, 100, { size: 128 })
    generator.dispose()
    room.dispose()
    return reflections.texture
}

function forEachMaterial(root: T.Object3D, configure: (material: T.Material) => void) {
    root.traverse(node => {
        if (!(node instanceof T.Mesh)) return
        for (const material of Array.isArray(node.material) ? node.material : [node.material]) {
            configure(material)
        }
    })
}

function configureMaterials(root: T.Object3D, reflections: T.Texture) {
    const brakeLights = new Set<T.MeshStandardMaterial>()
    forEachMaterial(root, material => {
        if (material.transparent) material.depthWrite = false
        if (!(material instanceof T.MeshStandardMaterial)) return
        material.envMap = reflections
        material.envMapIntensity = .55
        if (material.name === 'brake_lights') brakeLights.add(material)
    })
    return brakeLights
}

export async function loadGR86(renderer: T.WebGLRenderer, road: T.Plane) {
    const manager = new T.LoadingManager()
    let textureFailed = false
    manager.onError = () => { textureFailed = true }
    const loader = new GLTFLoader(manager).setMeshoptDecoder(MeshoptDecoder)
    async function load(file: string) {
        const url = `${import.meta.env.BASE_URL}${__GR86_PATH__}${file}.glb`
        const { scene } = await loader.loadAsync(url)
        if (textureFailed) throw new ModelError('Не удалось прочитать текстуру.')
        return scene
    }

    const exterior = await load('exterior')
    const body = requireNode(exterior, 'BODY')
    const low = cockpit(exterior, 'LR')
    const wheels = ['LF', 'RF', 'LR', 'RR'].map(side => {
        const hub = requireNode(exterior, `HUB_${side}`)
        const wheel = requireNode(hub, `WHEEL_${side}`)
        forEachMaterial(wheel, material => { material.clippingPlanes = [road] })
        return { hub, wheel }
    })

    const reflections = createReflections(renderer)
    const brakeLights = configureMaterials(exterior, reflections)
    if (!brakeLights.size) throw new ModelError('В модели отсутствуют стоп-сигналы.')

    async function loadInterior() {
        const interior = await load('interior')
        const high = cockpit(interior, 'HR')
        configureMaterials(interior, reflections)
        return high
    }

    function setBraking(braking: boolean) {
        for (const light of brakeLights) light.emissiveIntensity = braking ? 3 : .03
    }

    return { body, low, wheels, setBraking, loadInterior }
}
