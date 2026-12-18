import { Vector3, type Camera } from 'three'
import { sprungCenter } from './coupe'
import type { Dynamics } from './dynamics'
import { storeBox } from './parking'
import { Signals, type Frame } from './signals'
import processor from './processor.ts?worker&url'

export type Path = {
    left: number
    right: number
    shadow: number
    echoShadow: number
    echoLeft: number
    echoRight: number
    delay: number
}

export type AudioMessage =
    | { kind: 'settings', levels: number[] }
    | { kind: 'pause' | 'reset', generation: number }
    | { kind: 'frames', generation: number, first: number, frames: Frame[], inside: boolean, paths: Path[] }

type Diagnostics = {
    underruns: number
    skipped: number
    limited: number
    peak: number
    monoPeak: number
    bufferedMs: number
}

type Listener = {
    position: Vector3
    right: Vector3
    inside: boolean
}

function stereoGains(ray: Vector3, listener: Listener, facing: number) {
    const distance = ray.length()
    const lateral = ray.normalize().dot(listener.right)
    const pan = listener.inside ? lateral : Math.tanh(3 * lateral)
    const directivity = 1 + (listener.inside ? .27 : .4) * facing
    const gain = directivity * 2.6 / Math.max(2.6, distance)
    return {
        left: gain * Math.sqrt(Math.max(0, .5 - .5 * pan)),
        right: gain * Math.sqrt(Math.max(0, .5 + .5 * pan)),
        shadow: listener.inside ? 0 : .82 * Math.max(0, -facing),
        distance
    }
}

function propagation(source: Vector3,
    listener: Listener,
    parking: boolean,
    axis?: Vector3): Path {
    const { position } = listener
    const facing = axis ? position.clone().sub(source).normalize().dot(axis) : 0
    const direct = stereoGains(source.clone().sub(position), listener, facing)
    const path = {
        left: direct.left,
        right: direct.right,
        shadow: direct.shadow,
        echoShadow: 0,
        echoLeft: 0,
        echoRight: 0,
        delay: 0
    }

    const plane = storeBox.maxZ
    if (!parking || position.z <= plane || source.z <= plane) return path
    const image = source.clone()
    image.z = 2 * plane - source.z
    const point = position.clone().lerp(image, (plane - position.z) / (image.z - position.z))
    if (point.x < storeBox.minX || point.x > storeBox.maxX || point.y < 0 || point.y > 7.6) return path

    const towardWall = axis && !listener.inside ? point.sub(source).normalize().dot(axis) : 0
    const echo = stereoGains(image.sub(position), listener, towardWall)
    path.echoLeft = .48 * echo.left
    path.echoRight = .48 * echo.right
    path.echoShadow = echo.shadow
    path.delay = (echo.distance - direct.distance) / 343
    return path
}

function acousticPaths(car: Dynamics, camera: Camera, inside: boolean) {
    const listener = {
        position: camera.getWorldPosition(new Vector3()),
        right: new Vector3().setFromMatrixColumn(camera.matrixWorld, 0).normalize(),
        inside
    }
    const parking = car.barriers !== undefined
    const paths = car.wheels.map(wheel => {
        const hub = wheel.arm.clone().applyQuaternion(car.orientation).add(car.center)
        return propagation(hub, listener, parking)
    })

    const source = (height: number, z: number) => new Vector3(0, height, z)
        .sub(new Vector3().fromArray(sprungCenter)).applyQuaternion(car.orientation).add(car.center)
    const rear = new Vector3(0, 0, 1).applyQuaternion(car.orientation)
    const front = inside ? undefined : rear.clone().negate()
    paths.push(propagation(source(.6, -1.3), listener, parking, front))
    paths.push(propagation(source(.24, 2.05), listener, parking, rear))
    paths.push(propagation(car.center, listener, parking))
    return paths
}

export class Sound {
    private context?: AudioContext
    private node?: AudioWorkletNode
    private starting?: Promise<void>
    private signals = new Signals()
    private generation = 0
    private steps = 0
    private paused = false
    private frames: Frame[] = []
    private car?: Dynamics
    private levels = [1, 1, 1, 1, 1]
    diagnostics?: Diagnostics

    async enable() {
        if (this.context) {
            if (this.context.state !== 'running') await this.context.resume()
            return
        }

        this.starting ??= this.start().finally(() => { this.starting = undefined })
        await this.starting
    }

    private async start() {
        const context = new AudioContext({ latencyHint: 'interactive' })
        try {
            await Promise.all([context.resume(), context.audioWorklet.addModule(processor)])
            const node = new AudioWorkletNode(context, 'car', { numberOfInputs: 0, outputChannelCount: [2] })
            node.port.onmessage = ({ data }) => { this.diagnostics = data }
            node.connect(context.destination)
            this.context = context
            this.node = node
            this.settings(this.levels)
            this.send({ kind: 'reset', generation: this.generation })
        } catch (error) {
            await context.close()
            throw error
        }
    }

    private send(message: AudioMessage) {
        this.node?.port.postMessage(message)
    }

    settings(levels: number[]) {
        this.levels = levels.slice()
        this.send({ kind: 'settings', levels: this.levels })
    }

    pause(paused: boolean) {
        if (paused === this.paused) return
        this.paused = paused
        if (paused) this.cancel('pause')
    }

    reset() {
        this.steps = 0
        this.signals = new Signals()
        this.cancel('reset')
    }

    private cancel(kind: 'pause' | 'reset') {
        this.frames = []
        this.car = undefined
        this.send({ kind, generation: ++this.generation })
    }

    step(car: Dynamics, dt: number) {
        this.steps++
        if (!this.node || !this.diagnostics) return
        const frame = this.signals.step(car, dt)
        if (this.paused) return
        this.frames.push(frame)
        this.car = car
    }

    view(camera: Camera, inside: boolean) {
        if (!this.car) return
        this.send({
            kind: 'frames', generation: this.generation, first: this.steps - this.frames.length,
            frames: this.frames, inside, paths: acousticPaths(this.car, camera, inside)
        })
        this.frames = []
        this.car = undefined
    }
}
