import { stepsPerSecond } from './clock'
import type { Frame } from './signals'
import type { AudioMessage, Path } from './sound'
import { PowerSound, WheelSound, AirSound, ImpactSound } from './synthesis'

declare const sampleRate: number
declare const currentFrame: number
declare class AudioWorkletProcessor {
    readonly port: MessagePort
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void

const samplesPerStep = sampleRate / stepsPerSecond
const slew = 1 - Math.exp(-1 / (.022 * sampleRate))
const fade = 1 - Math.exp(-1 / (.005 * sampleRate))
const cabinFilter = 1 - Math.exp(-2 * Math.PI * 1130 / sampleRate)
const bodyFilter = 1 - Math.exp(-2 * Math.PI * 168 / sampleRate)
const echoFilter = 1 - Math.exp(-2 * Math.PI * 2240 / sampleRate)

class SpatialChannel {
    private readonly delay = new Float32Array(Math.ceil(.64 * sampleRate) + 1)
    private cursor = 0
    private muffled = 0
    private body = 0
    private reflected = 0
    private shadow = 0
    private echoShadow = 0
    private directLeft = 0
    private directRight = 0
    private echoLeft = 0
    private echoRight = 0
    private tap = 0
    private oldTap = 0
    private blend = 1
    left = 0
    right = 0

    silence() {
        this.delay.fill(0)
        this.reflected = this.muffled = this.body = 0
    }

    sample(signal: number, path: Path, inside: number) {
        this.muffled += cabinFilter * (signal - this.muffled)
        this.body += bodyFilter * (signal - this.body)
        const source = signal + inside * (.75 * this.muffled + .58 * this.body - signal)
        this.shadow += slew * (path.shadow - this.shadow)
        this.echoShadow += slew * (path.echoShadow - this.echoShadow)
        const direct = source + this.shadow * (this.body - source)
        const reflected = source + this.echoShadow * (this.body - source)

        this.directLeft += slew * (path.left - this.directLeft)
        this.directRight += slew * (path.right - this.directRight)
        this.echoLeft += slew * (path.echoLeft - this.echoLeft)
        this.echoRight += slew * (path.echoRight - this.echoRight)
        this.left = direct * this.directLeft
        this.right = direct * this.directRight

        this.reflected += echoFilter * (reflected - this.reflected)
        this.delay[this.cursor] = this.reflected
        const tap = Math.round(path.delay * sampleRate)
        if (tap !== this.tap && this.blend >= 1) {
            this.oldTap = this.tap
            this.tap = tap
            this.blend = 0
        }
        const n = this.delay.length
        const delayed = this.delay[(this.cursor + n - this.tap) % n]
        const previous = this.delay[(this.cursor + n - this.oldTap) % n]
        const echo = previous + (delayed - previous) * this.blend
        this.blend = Math.min(1, this.blend + 75 / sampleRate)
        this.cursor = (this.cursor + 1) % n
        this.left += echo * this.echoLeft
        this.right += echo * this.echoRight
    }
}

class Mixer {
    private readonly power = new PowerSound()
    private readonly wheels = Array.from({ length: 4 }, () => new WheelSound())
    private readonly air = new AirSound()
    private readonly paths = Array.from({ length: 7 }, () => new SpatialChannel())
    private readonly transmission = new ImpactSound()
    private readonly impacts = Array.from({ length: 4 }, () => ({
        impact: new ImpactSound(), stop: new ImpactSound(), wall: new ImpactSound()
    }))
    private readonly gains = [0, 0, 0, 0, 0]
    private cabin = 0
    left = 0
    right = 0

    pause() {
        this.transmission.silence()
        for (const voices of this.impacts) {
            voices.impact.silence()
            voices.stop.silence()
            voices.wall.silence()
        }
        for (const path of this.paths) path.silence()
    }

    startStep(frame: Frame, step: number) {
        this.power.startStep(frame, step)
        this.air.startStep(step)
        for (let i = 0; i < 4; i++) this.wheels[i].startStep(frame.wheels[i], i, step)
        for (const event of frame.events) {
            const voice = event.kind === 'shift' || event.kind === 'lash'
                ? this.transmission : this.impacts[event.wheel][event.kind]
            voice.trigger(event, step)
        }
    }

    sample(a: Frame,
        b: Frame,
        t: number,
        paths: Path[],
        inside: boolean,
        levels: number[]) {

        const gains = this.gains
        for (let i = 0; i < 5; i++) gains[i] += slew * (levels[i] - gains[i])
        this.cabin += slew * (Number(inside) - this.cabin)
        this.power.sample(a, b, t)
        this.air.sample(a, b, t)
        const scrape = gains[4] * this.air.scrape
        for (let i = 0; i < 4; i++) {
            const wheel = this.wheels[i]
            wheel.sample(a.wheels[i], b.wheels[i], t)
            const voices = this.impacts[i]
            const impact = voices.impact.sample() + voices.stop.sample() + voices.wall.sample()
            const source = gains[2] * wheel.tyre + gains[4] * (impact + wheel.shock)
                + (a.scrapedWheel === i ? scrape : 0)
            this.paths[i].sample(source, paths[i], this.cabin)
        }

        this.paths[4].sample(gains[1] * this.power.front, paths[4], this.cabin)
        this.paths[5].sample(gains[1] * this.power.rear, paths[5], this.cabin)
        const center = gains[1] * (this.power.center + this.transmission.sample())
            + gains[3] * this.air.air + (a.scrapedWheel < 0 ? scrape : 0)
        this.paths[6].sample(center, paths[6], this.cabin)
        this.left = this.right = 0
        for (let i = 0; i < 7; i++) {
            this.left += this.paths[i].left
            this.right += this.paths[i].right
        }
        this.left *= gains[0]
        this.right *= gains[0]
    }
}

type TimedFrame = { at: number, step: number, frame: Frame }

class CarProcessor extends AudioWorkletProcessor {
    private mixer = new Mixer()
    private readonly queue: TimedFrame[] = []
    private generation = 0
    private origin?: number
    private anchorPending = false
    private active?: TimedFrame
    private arrival?: number
    private reserve = .03 * sampleRate
    private levels = [1, 1, 1, 1, 1]
    private paths: Path[] = []
    private inside = false
    private gain = 0
    private limit = 1
    private outLeft = 0
    private outRight = 0
    private starved = false
    private diagnostics = { underruns: 0, skipped: 0, limited: 0, peak: 0, monoPeak: 0, bufferedMs: 0 }
    private reportAt = 0

    constructor() {
        super()
        this.port.onmessage = ({ data }) => this.receive(data)
    }

    private receive(message: AudioMessage) {
        if (message.kind === 'settings') {
            this.levels = message.levels
            return
        }
        if (message.kind !== 'frames') {
            this.generation = message.generation
            this.queue.length = 0
            this.active = this.arrival = this.origin = undefined
            this.starved = false
            this.gain = 0
            if (message.kind === 'reset') {
                this.mixer = new Mixer()
                this.limit = 1
            } else {
                this.mixer.pause()
            }
            return
        }
        if (message.generation !== this.generation) return

        this.inside = message.inside
        this.paths = message.paths
        if (this.arrival !== undefined) {
            const interval = (currentFrame - this.arrival) / sampleRate
            const target = Math.max(.03, Math.min(.09, interval * 1.65)) * sampleRate
            this.reserve += (target - this.reserve) * (target > this.reserve ? .5 : .025)
        }
        this.arrival = currentFrame

        const first = message.first
        const offset = first * samplesPerStep
        const lead = this.origin === undefined ? 0 : this.origin + offset - currentFrame
        if (this.origin === undefined || lead < -this.reserve || lead > .18 * sampleRate) {
            this.diagnostics.skipped += this.queue.length
            this.queue.length = 0
            const delay = Math.max(this.reserve, message.frames.length * samplesPerStep * 1.2)
            this.origin = currentFrame + delay - offset
            this.anchorPending = true
        }

        for (let i = 0; i < message.frames.length; i++) {
            const step = first + i
            const at = Math.round(this.origin + step * samplesPerStep)
            if (at < currentFrame) {
                this.diagnostics.skipped++
                continue
            }
            this.queue.push({ at, step, frame: message.frames[i] })
        }
    }

    private sample(now: number) {
        if (this.queue.length && this.queue[0].at <= now) {
            while (this.queue.length > 1 && this.queue[1].at <= now) {
                this.queue.shift()
                this.diagnostics.skipped++
            }
            this.active = this.queue.shift()!
            this.mixer.startStep(this.active.frame, this.active.step)
            this.starved = false
        }
        if (!this.active) {
            this.outLeft *= 1 - fade
            this.outRight *= 1 - fade
            return
        }

        const elapsed = now - this.active.at
        const future = this.queue[0]
        if (!future && elapsed > samplesPerStep && !this.starved) {
            this.diagnostics.underruns++
            this.starved = true
        }
        const present = elapsed < samplesPerStep + .016 * sampleRate
        this.gain += fade * (Number(present) - this.gain)
        const frame = this.active.frame
        const t = future ? Math.min(1, Math.max(0, elapsed / (future.at - this.active.at))) : 0
        this.mixer.sample(frame, future?.frame ?? frame, t, this.paths, this.inside, this.levels)

        const left = this.gain * this.mixer.left
        const right = this.gain * this.mixer.right
        const peak = Math.max(Math.abs(left), Math.abs(right))
        this.diagnostics.peak = Math.max(this.diagnostics.peak, peak)
        this.diagnostics.monoPeak = Math.max(this.diagnostics.monoPeak, .5 * Math.abs(left + right))
        if (peak > .94) this.diagnostics.limited++
        this.limit += (1 - this.limit) * .25 * slew
        if (peak * this.limit > .94) this.limit = .94 / peak
        this.outLeft = left * this.limit
        this.outRight = right * this.limit
    }

    process(_inputs: Float32Array[][], outputs: Float32Array[][]) {
        if (this.anchorPending && this.origin !== undefined && this.queue.length) {
            // При запуске узла время первой отрисовки блока может опередить приём пакета.
            const shift = Math.max(0, currentFrame + Math.round(this.reserve) - this.queue[0].at)
            this.origin += shift
            for (const frame of this.queue) frame.at += shift
            this.anchorPending = false
            this.arrival = currentFrame
        }

        const [left, right] = outputs[0]
        for (let i = 0; i < left.length; i++) {
            this.sample(currentFrame + i)
            left[i] = this.outLeft
            right[i] = this.outRight
        }

        if (currentFrame >= this.reportAt) {
            this.reportAt = currentFrame + sampleRate
            this.diagnostics.bufferedMs = this.queue.length * 1000 / stepsPerSecond
            this.port.postMessage(this.diagnostics)
        }
        return true
    }
}

registerProcessor('car', CarProcessor)
