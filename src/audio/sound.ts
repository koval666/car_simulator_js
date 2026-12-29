import { audioPacketSteps, type Path, type AudioMessage, type Diagnostics, type WorkletView, type WorkletOptions } from './protocol'
import { Vector3, type Quaternion, type Camera } from 'three'
import { gr86Usdm } from '../vehicle/catalog'
import { coupe, sprungCenter, vehicleProfile } from '../vehicle/coupe'
import type { SoundProfile } from '../vehicle/profile'
import type { Instruments } from '../simulation/telemetry'
import type { Facade, Walls } from '../world/obstacles'
import type { Frame } from './signals'
import { BufferedAudio } from './bufferedAudio'
import AudioWorker from './audio-worker?worker'
import worklet from './worklet.ts?worker&url'

const soundSpeed = 343

type Sources = {
    center: Vector3
    linear: Vector3
    orientation: Quaternion
    arms: number[][]
    reflector?: Facade | Walls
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

function facadeReflection(source: Vector3, position: Vector3, facade: Facade) {
    const plane = facade.z
    if (position.z <= plane || source.z <= plane) return
    const image = source.clone()
    image.z = 2 * plane - source.z
    const point = position.clone().lerp(image, (plane - position.z) / (image.z - position.z))
    if (point.x < facade.minX || point.x > facade.maxX || point.y < 0 || point.y > facade.height) return
    return { image, point, gain: .48 }
}

function barrierReflection(source: Vector3, position: Vector3, walls: Walls) {
    const segments = walls.near(source.x, source.z)
    if (!segments) return

    let nearest
    let distance = Infinity
    for (const wall of segments) {
        const { x, z, tx, tz } = wall
        const from = (source.z - z) * tx - (source.x - x) * tz
        const to = (position.z - z) * tx - (position.x - x) * tz
        if (from * to <= 0 || Math.abs(from) > 8) continue

        const image = source.clone()
        image.x += 2 * tz * from
        image.z -= 2 * tx * from
        const point = position.clone().lerp(image, to / (from + to))
        const along = (point.x - x) * tx + (point.z - z) * tz
        if (along < 0 || along > wall.length || point.y < wall.bottom || point.y > wall.top) continue

        const length = image.distanceToSquared(position)
        if (length >= distance) continue
        distance = length
        nearest = { image, point, gain: .32 * (1 - Math.abs(from) / 8) }
    }
    return nearest
}

function propagation(source: Vector3,
    listener: Listener,
    environment: Sources,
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

    const { reflector } = environment
    if (!reflector) return path
    const reflection = 'near' in reflector ? barrierReflection(source, position, reflector)
        : facadeReflection(source, position, reflector)
    if (!reflection) return path
    const { image, point, gain } = reflection

    const towardWall = axis && !listener.inside ? point.sub(source).normalize().dot(axis) : 0
    const echo = stereoGains(image.sub(position), listener, towardWall)
    path.echoLeft = gain * echo.left
    path.echoRight = gain * echo.right
    path.echoShadow = echo.shadow
    path.delay = (echo.distance - direct.distance) / soundSpeed
    return path
}

function travelTime(car: Sources, listener: Vector3) {
    const relative = car.center.clone().sub(listener)
    const projection = relative.dot(car.linear)
    const difference = soundSpeed ** 2 - car.linear.lengthSq()
    if (difference <= 0) return
    return (Math.sqrt(projection ** 2 + difference * relative.lengthSq()) - projection) / difference
}

function acousticPaths(car: Sources, listener: Listener) {
    const paths = car.arms.map(arm => {
        const hub = new Vector3().fromArray(arm).applyQuaternion(car.orientation).add(car.center)
        return propagation(hub, listener, car)
    })

    const center = new Vector3().fromArray(sprungCenter)
    const source = (height: number, z: number, axis?: Vector3) => {
        const position = new Vector3(0, height, z).sub(center).applyQuaternion(car.orientation).add(car.center)
        return propagation(position, listener, car, axis)
    }
    const rear = new Vector3(0, 0, 1).applyQuaternion(car.orientation)
    const position = vehicleProfile.sound.position
    const direction = position === 'rear' ? 1 : position === 'front' ? -1 : 0
    const axis = listener.inside || !direction ? undefined : rear.clone().multiplyScalar(direction)
    const axle = coupe.wheelbase / 2
    const outlet = coupe.length - coupe.frontOverhang - axle - .03
    paths.push(source(.48, direction * axle, axis))
    paths.push(source(.28, outlet, rear))
    paths.push(propagation(car.center, listener, car))
    paths.push(source(.6, direction * (axle + .41), axis))
    paths.push(source(.32, direction * .55))
    paths.push(source(.3, axle * (1 - 2 * vehicleProfile.transmission.frontShare)))
    return paths
}

function createSynthesisProfile() {
    const { id, sound } = vehicleProfile
    if (id !== 'sts_e60_m5') return sound

    const hasEngineCurves = [sound.cabin, sound.exterior].some(view => view.drive.length || view.coast.length)
    if (hasEngineCurves || sound.exhaustDrive.length || sound.exhaustCoast.length) return sound

    const gr86 = gr86Usdm.sound
    return {
        ...sound,
        idleHarmonics: gr86.idleHarmonics,
        driveHarmonics: gr86.driveHarmonics,
        coastHarmonics: gr86.coastHarmonics,
        cabin: gr86.cabin,
        exterior: gr86.exterior,
        exhaustDrive: gr86.exhaustDrive,
        exhaustCoast: gr86.exhaustCoast
    }
}

function createWorkletOptions(): WorkletOptions {
    const profile = createSynthesisProfile()
    const frames = Array.from({ length: audioPacketSteps }, (_, i) => ({
        rpm: profile.idleRpm + .1 * (i + 1), load: .1, throttle: .1, firing: true, gear: 0,
        shaft: .1, input: .1, torque: .1, clutch: .1, differential: .1, speed: .1, scrape: 0, scrapedWheel: -1,
        wheels: Array.from({ length: 4 }, () => ({
            contact: true, speed: .1, spin: .1, rolling: .1, slip: .1, longitudinal: .1, grip: .1,
            rough: 0, roughSlip: 0, grass: 0, gravel: 0, looseSlip: 0, damper: .1
        })),
        events: []
    }))
    const paths = Array.from({ length: 10 }, () => ({
        left: .5, right: .5, shadow: .1, echoShadow: .1, echoLeft: .1, echoRight: .1, delay: .01
    }))
    return { profile, warmup: { first: 0, frames, paths, inside: false } }
}

function createAudioWorker() {
    const worker = new AudioWorker()
    worker.postMessage(createSynthesisProfile())
    return worker
}

async function preloadWorklet() {
    if (import.meta.env.DEV) {
        // В режиме разработки Vite оставляет импорты от корня сайта. У blob-адреса нет такого корня.
        const link = document.createElement('link')
        link.rel = 'modulepreload'
        link.href = worklet
        document.head.append(link)
        return
    }

    try {
        const response = await fetch(worklet)
        if (response.ok) return await response.blob()
    } catch (error) {
        console.warn('Не удалось заранее загрузить AudioWorklet', error)
    }
}

async function registerWorklet(output: AudioWorklet, source?: Blob) {
    if (!source) return output.addModule(worklet)

    const url = URL.createObjectURL(source)
    try {
        await output.addModule(url)
    } catch {
        // Политика безопасности сайта может разрешать загрузку только с исходного адреса.
        await output.addModule(worklet)
    } finally {
        URL.revokeObjectURL(url)
    }
}

export class Sound {
    private readonly workletSource?: Promise<Blob | undefined>
    private preparedWorker?: Worker
    private context?: AudioContext
    private node?: AudioWorkletNode
    private stream?: { source?: MessagePort }
    private buffered?: BufferedAudio
    private workletError?: string
    private initialState?: AudioContextState
    error?: string
    private generation = 0
    private first = 0
    private paused = true
    private frames: Frame[] = []
    private car?: Sources
    private levels = [1, 1, 1, 1, 1]
    diagnostics?: Diagnostics

    constructor(private readonly setAudioOutput: (port: MessagePort | undefined) => void) {
        if (typeof AudioContext === 'undefined') return

        if (typeof AudioWorkletNode !== 'undefined' && 'audioWorklet' in AudioContext.prototype) {
            this.workletSource = preloadWorklet()
            return
        }

        try {
            const worker = createAudioWorker()
            this.preparedWorker = worker
            worker.onmessage = ({ data }) => { this.diagnostics = data }
            worker.onerror = () => {
                worker.terminate()
                this.preparedWorker = undefined
            }
        } catch (error) {
            console.warn('Не удалось заранее загрузить звуковой процессор', error)
        }
    }

    get playback() {
        const context = this.context
        return {
            state: context?.state,
            initialState: this.initialState,
            paused: this.paused,
            mode: this.node ? 'AudioWorklet' : this.buffered ? 'Web Worker' : undefined,
            workletError: this.workletError
        }
    }

    enable() {
        if (this.context?.state === 'closed') this.disconnect()
        if (!this.context) {
            this.error = undefined
            this.workletError = undefined
            try {
                const context = new AudioContext({ latencyHint: 'interactive' })
                this.context = context
                this.initialState = context.state
                context.onstatechange = () => {
                    if (context.state !== 'running') this.cancel('pause')
                    else {
                        this.error = undefined
                        this.startStream()
                    }
                }
                void this.start(context)
            } catch (error) {
                this.fail('Не удалось открыть аудиоустройство', error)
                return
            }
        }
        this.resume()
    }

    resume() {
        const context = this.context
        if (!context || context.state === 'running' || context.state === 'closed') return
        void context.resume().catch(error => {
            if (this.context === context && context.state !== 'running') {
                this.fail('Браузер не возобновил звук', error)
            }
        })
    }

    private async start(context: AudioContext) {
        if (!this.workletSource || !context.audioWorklet) {
            this.startBuffered(context, window.isSecureContext ? 'AudioWorklet недоступен' : 'HTTP без AudioWorklet')
            return
        }

        try {
            await registerWorklet(context.audioWorklet, await this.workletSource)
            if (context !== this.context) return

            const node = new AudioWorkletNode(context, 'car', {
                numberOfInputs: 0, outputChannelCount: [2], processorOptions: createWorkletOptions()
            })
            this.node = node
            node.port.onmessage = ({ data }) => {
                if (node !== this.node) return
                if (!data) return this.startBuffered(context, 'Не удалось подключить поток AudioWorklet')
                this.diagnostics = data
                this.startStream()
            }
            node.onprocessorerror = () => this.startBuffered(context, 'Ошибка AudioWorklet')
            node.connect(context.destination)
            this.initializeOutput()
        } catch (error) {
            const reason = error instanceof Error ? error.name : String(error)
            this.startBuffered(context, 'Сбой загрузки AudioWorklet: ' + reason)
        }
    }

    private startBuffered(context: AudioContext, reason: string) {
        if (context !== this.context || this.buffered) return
        if (this.node) this.disconnectOutput()
        this.workletError = reason
        try {
            const worker = this.preparedWorker ?? createAudioWorker()
            this.preparedWorker = undefined
            this.buffered = new BufferedAudio(context,
                worker,
                data => { this.diagnostics = data },
                error => this.fail('Не загрузился резервный процессор', error))
            this.initializeOutput()
        } catch (error) {
            this.fail('Не удалось запустить резервный вывод', error)
        }
    }

    private initializeOutput() {
        this.send({ kind: 'settings', levels: this.levels })
        this.send({ kind: 'reset', generation: this.generation })
    }

    private disconnectOutput() {
        this.stopStream()
        if (this.node) {
            this.node.onprocessorerror = null
            this.node.port.close()
            this.node.disconnect()
            this.node = undefined
        }
        this.buffered?.close()
        this.buffered = undefined
        this.diagnostics = undefined
    }

    private disconnect() {
        const context = this.context
        if (!context) return
        context.onstatechange = null
        this.cancel('pause')
        this.disconnectOutput()
        if (context.state !== 'closed') void context.close()
        this.context = undefined
    }

    private fail(message: string, error: unknown) {
        console.warn(message, error)
        this.error = message
        this.disconnect()
    }

    private send(message: AudioMessage) {
        this.node?.port.postMessage(message)
        this.buffered?.send(message)
    }

    settings(levels: number[]) {
        this.levels = levels.slice()
        this.send({ kind: 'settings', levels: this.levels })
    }

    pause(paused: boolean) {
        if (paused === this.paused) return
        this.paused = paused
        if (paused) this.cancel('pause')
        else this.startStream()
    }

    reset() {
        this.cancel('reset')
    }

    refreshVehicle() {
        if (this.preparedWorker) this.diagnostics = undefined
        this.preparedWorker?.terminate()
        this.preparedWorker = undefined
        this.cancel('reset', createSynthesisProfile())
    }

    private cancel(kind: 'pause' | 'reset', profile?: SoundProfile) {
        this.stopStream()
        this.frames = []
        this.car = undefined
        this.send({ kind, generation: ++this.generation, profile })
    }

    private startStream() {
        if (!this.node || this.stream || this.paused || !this.diagnostics || this.context?.state !== 'running') return
        const { port1, port2 } = new MessageChannel()
        this.stream = { source: port2 }
        this.setAudioOutput(port1)
    }

    private stopStream() {
        if (!this.stream) return
        this.stream.source?.close()
        this.stream = undefined
        this.setAudioOutput(undefined)
    }

    append(first: number,
        frames: Frame[],
        instruments: Instruments,
        orientation: Quaternion,
        reflector?: Facade | Walls) {

        if (!frames.length || this.paused || !this.diagnostics || this.context?.state !== 'running') return
        if (this.buffered) {
            if (!this.frames.length) this.first = first - 1
            this.frames.push(...frames)
        }

        this.car = {
            center: new Vector3().fromArray(instruments.center),
            linear: new Vector3().fromArray(instruments.linear),
            orientation, arms: instruments.arms, reflector
        }
    }

    view(camera: Camera, inside: boolean, fixed: boolean) {
        if (!this.car) return
        const listener = {
            position: camera.getWorldPosition(new Vector3()),
            right: new Vector3().setFromMatrixColumn(camera.matrixWorld, 0).normalize(),
            inside
        }
        const travel = fixed ? travelTime(this.car, listener.position) : undefined
        const paths = acousticPaths(this.car, listener)
        const generation = this.generation
        if (this.node && this.stream) {
            const source = this.stream.source
            const view: WorkletView = { kind: 'view', generation, source, inside, paths, travel }
            this.node.port.postMessage(view, source ? [source] : [])
            this.stream.source = undefined
        } else if (this.buffered && this.frames.length) {
            this.send({ kind: 'frames', generation, first: this.first, frames: this.frames, inside, paths, travel })
            this.frames = []
        }
        this.car = undefined
    }
}
