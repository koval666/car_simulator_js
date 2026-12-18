import { Vector3, type Camera } from 'three'
import { sprungCenter } from './coupe'
import type { Dynamics } from './dynamics'
import { storeBox } from './parking'
import { Signals, type Frame } from './signals'
import processor from './processor.ts?worker&url'

export type Path = {
    left: number
    right: number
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

function propagation(source: Vector3,
    listener: Vector3,
    right: Vector3,
    parking: boolean,
    directivity = 1): Path {
    const ray = source.clone().sub(listener)
    const distance = ray.length()
    const pan = ray.normalize().dot(right)
    const gain = directivity * 2.6 / Math.max(2.6, distance)
    const path = {
        left: gain * Math.sqrt(Math.max(0, .5 - .5 * pan)),
        right: gain * Math.sqrt(Math.max(0, .5 + .5 * pan)),
        echoLeft: 0,
        echoRight: 0,
        delay: 0
    }

    const plane = storeBox.maxZ
    if (!parking || listener.z <= plane || source.z <= plane) return path
    const image = source.clone()
    image.z = 2 * plane - source.z
    const point = listener.clone().lerp(image, (plane - listener.z) / (image.z - listener.z))
    if (point.x < storeBox.minX || point.x > storeBox.maxX || point.y < 0 || point.y > 7.6) return path

    const reflected = image.sub(listener)
    const length = reflected.length()
    const echoPan = reflected.normalize().dot(right)
    const echoGain = .48 * 2.6 / Math.max(2.6, length)
    path.echoLeft = echoGain * Math.sqrt(Math.max(0, .5 - .5 * echoPan))
    path.echoRight = echoGain * Math.sqrt(Math.max(0, .5 + .5 * echoPan))
    path.delay = (length - distance) / 343
    return path
}

function acousticPaths(car: Dynamics, camera: Camera) {
    const listener = camera.getWorldPosition(new Vector3())
    const right = new Vector3().setFromMatrixColumn(camera.matrixWorld, 0).normalize()
    const parking = car.barriers !== undefined
    const paths = car.wheels.map(wheel => {
        const hub = wheel.arm.clone().applyQuaternion(car.orientation).add(car.center)
        return propagation(hub, listener, right, parking)
    })

    const source = (height: number, z: number) => new Vector3(0, height, z)
        .sub(new Vector3().fromArray(sprungCenter)).applyQuaternion(car.orientation).add(car.center)
    const exhaust = source(.24, 2.05)
    const rear = new Vector3(0, 0, 1).applyQuaternion(car.orientation)
    const direction = listener.clone().sub(exhaust).normalize().dot(rear)
    paths.push(propagation(source(.6, -1.3), listener, right, parking))
    paths.push(propagation(exhaust, listener, right, parking, 1 + .27 * direction))
    paths.push(propagation(car.center, listener, right, parking))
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
            frames: this.frames, inside, paths: acousticPaths(this.car, camera)
        })
        this.frames = []
        this.car = undefined
    }
}
