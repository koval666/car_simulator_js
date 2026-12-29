import { stepsPerSecond } from '../simulation/clock'
import type { Frame } from './signals'
import type { AudioMessage, AudioPacket, AudioView, Path } from './protocol'
import { createSynthesis, sampleRate } from './synthesis'
import type { SoundProfile } from '../vehicle/profile'

const samplesPerStep = sampleRate / stepsPerSecond
const minimumReserve = .03 * sampleRate
const maximumReserve = .06 * sampleRate
const maxQueuedSteps = Math.round(.5 * stepsPerSecond)
const maxStartupSteps = Math.round(1.2 * stepsPerSecond)
const holdSamples = .08 * sampleRate
const slew = 1 - Math.exp(-1 / (.022 * sampleRate))
const fade = 1 - Math.exp(-1 / (.005 * sampleRate))
const bodyFilter = 1 - Math.exp(-2 * Math.PI * 168 / sampleRate)
const echoFilter = 1 - Math.exp(-2 * Math.PI * 2240 / sampleRate)

class SpatialChannel {
    private readonly cabinFilter: number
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

    constructor(cutoff = 1130, private readonly cabinGain = 1) {
        this.cabinFilter = 1 - Math.exp(-2 * Math.PI * cutoff / sampleRate)
    }

    silence() {
        this.delay.fill(0)
        this.reflected = this.muffled = this.body = 0
    }

    sample(signal: number, path: Path, inside: number) {
        this.muffled += this.cabinFilter * (signal - this.muffled)
        this.body += bodyFilter * (signal - this.body)
        const cabin = this.cabinGain * (.75 * this.muffled + .58 * this.body)
        const source = signal + inside * (cabin - signal)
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

class TravelDelay {
    private readonly leftHistory = new Float32Array(2 * sampleRate + 2)
    private readonly rightHistory = new Float32Array(this.leftHistory.length)
    private cursor = 0
    private target?: number
    private smoothed = 0
    private tap = 0
    private mix = 0
    private available = 0
    left = 0
    right = 0

    setTravel(seconds?: number) {
        const target = seconds === undefined ? undefined
            : Math.min(this.leftHistory.length - 2, seconds * sampleRate)
        if (target === undefined || this.target === undefined || Math.abs(target - this.target) > .02 * sampleRate) {
            this.available = 0
        }
        this.target = target
    }

    silence() {
        this.leftHistory.fill(0)
        this.rightHistory.fill(0)
        this.mix = 0
        this.setTravel()
    }

    sample(left: number, right: number) {
        const n = this.leftHistory.length
        this.leftHistory[this.cursor] = left
        this.rightHistory[this.cursor] = right
        this.left = left
        this.right = right

        if (this.target === undefined || this.available < this.target) {
            this.mix = Math.max(0, this.mix - 75 / sampleRate)
        } else {
            if (!this.mix) this.smoothed = this.tap = this.target
            this.smoothed += slew * (this.target - this.smoothed)
            this.tap += slew * (this.smoothed - this.tap)
            this.mix = Math.min(1, this.mix + 75 / sampleRate)
        }

        if (this.mix) {
            const whole = Math.floor(this.tap)
            const fraction = this.tap - whole
            const a = (this.cursor + n - whole) % n
            const b = (a + n - 1) % n
            const delayedLeft = this.leftHistory[a] * (1 - fraction) + this.leftHistory[b] * fraction
            const delayedRight = this.rightHistory[a] * (1 - fraction) + this.rightHistory[b] * fraction
            this.left += this.mix * (delayedLeft - left)
            this.right += this.mix * (delayedRight - right)
        }
        this.cursor = (this.cursor + 1) % n
        this.available++
    }
}

class Mixer {
    readonly travel = new TravelDelay()
    private readonly paths = Array.from({ length: 10 }, (_, index) => {
        if (index === 4) return new SpatialChannel(760)
        if (index === 5) return new SpatialChannel(520, .38)
        return new SpatialChannel()
    })
    private readonly power
    private readonly wheels
    private readonly air
    private readonly transmission
    private readonly backfire
    private readonly impacts
    private readonly gains = [0, 0, 0, 0, 0]
    private cabin = 0
    left = 0
    right = 0

    constructor({ PowerSound, WheelSound, AirSound, ImpactSound }: ReturnType<typeof createSynthesis>) {
        this.power = new PowerSound()
        this.wheels = Array.from({ length: 4 }, () => new WheelSound())
        this.air = new AirSound()
        this.transmission = new ImpactSound()
        this.backfire = new ImpactSound()
        this.impacts = Array.from({ length: 4 }, () => ({
            impact: new ImpactSound(), stop: new ImpactSound(), wall: new ImpactSound()
        }))
    }

    pause() {
        this.travel.silence()
        this.transmission.silence()
        this.backfire.silence()
        for (const voices of this.impacts) {
            voices.impact.silence()
            voices.stop.silence()
            voices.wall.silence()
        }
        for (const path of this.paths) path.silence()
    }

    startStep(frame: Frame, step: number, inside: boolean) {
        this.power.startStep(frame, step, inside)
        this.air.startStep(step, frame.speed)
        for (let i = 0; i < 4; i++) this.wheels[i].startStep(frame.wheels[i], i, step)
        for (const event of frame.events) {
            const voice = event.kind === 'backfire' ? this.backfire
                : event.kind === 'shift' || event.kind === 'lash' ? this.transmission
                : this.impacts[event.wheel][event.kind]
            voice.trigger(event, step, inside)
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

        const engine = 2 * gains[1]
        this.paths[4].sample(engine * this.power.front, paths[4], this.cabin)
        this.paths[5].sample(engine * (this.power.rear + this.backfire.sample()), paths[5], this.cabin)
        const environment = gains[3] * this.air.air + (a.scrapedWheel < 0 ? scrape : 0)
        this.paths[6].sample(environment, paths[6], this.cabin)
        this.paths[7].sample(engine * this.power.intake, paths[7], this.cabin)
        const gearbox = this.power.center + this.transmission.sample()
        this.paths[8].sample(engine * gearbox, paths[8], this.cabin)
        this.paths[9].sample(engine * this.power.differential, paths[9], this.cabin)

        let left = 0
        let right = 0
        for (let i = 0; i < this.paths.length; i++) {
            left += this.paths[i].left
            right += this.paths[i].right
        }
        this.travel.sample(left, right)
        this.left = this.travel.left * gains[0]
        this.right = this.travel.right * gains[0]
    }
}

type TimedFrame = { at: number, step: number, frame: Frame }

export class CarProcessor {
    private synthesis
    private mixer: Mixer
    private readonly queue: TimedFrame[] = []
    private generation = 0
    private origin?: number
    private startup?: { first: number, at: number, diverged: boolean }
    private anchorPending = false
    private active?: TimedFrame
    private reserve = minimumReserve
    private levels = [1, 1, 1, 1, 1]
    private paths: Path[] = []
    private inside = false
    private gain = 0
    private limit = 1
    private outLeft = 0
    private outRight = 0
    private starved = false
    readonly diagnostics = { underruns: 0, skipped: 0, limited: 0, peak: 0, monoPeak: 0, bufferedMs: 0 }
    private reportAt = 0

    constructor(sound: SoundProfile | ReturnType<typeof createSynthesis>) {
        this.synthesis = 'PowerSound' in sound ? sound : createSynthesis(sound)
        this.mixer = new Mixer(this.synthesis)
    }

    createWarmup(packet: AudioPacket & AudioView) {
        // На слабом телефоне при первом запуске синтеза аудиочасы догоняли реальное время на сотни миллисекунд.
        const processor = new CarProcessor(this.synthesis)
        const message: AudioMessage = { kind: 'frames', generation: 0, ...packet }
        let scratch = new Float32Array(0)
        let samples = 0
        return (length: number) => {
            if (scratch.length !== length) scratch = new Float32Array(length)
            while (samples >= Math.round(message.first * samplesPerStep)) {
                processor.receive(message, samples)
                message.first += message.frames.length
            }
            processor.process(samples, scratch, scratch)
            samples += length
            return samples < .35 * sampleRate
        }
    }

    receive(message: AudioMessage, currentFrame: number) {
        if (message.kind === 'settings') {
            this.levels = message.levels
            return
        }
        if (message.kind !== 'frames') {
            this.generation = message.generation
            this.queue.length = 0
            this.active = this.origin = undefined
            this.startup = undefined
            this.reserve = minimumReserve
            this.starved = false
            this.gain = 0
            if (message.kind === 'reset') {
                if (message.profile) this.synthesis = createSynthesis(message.profile)
                this.mixer = new Mixer(this.synthesis)
                this.limit = 1
            } else {
                this.mixer.pause()
            }
            return
        }
        if (message.generation !== this.generation) return

        this.inside = message.inside
        this.paths = message.paths
        this.mixer.travel.setTravel(message.travel)
        const first = message.first
        const offset = first * samplesPerStep
        const duration = message.frames.length * samplesPerStep
        let lead = this.origin === undefined ? this.reserve : this.origin + offset - currentFrame
        const recovering = this.startupClocksDiverged(first, currentFrame)
        if (this.origin === undefined) {
            this.anchorPending = true
        } else if (lead > (recovering ? .30 : .18) * sampleRate) {
            lead = this.compressQueue(currentFrame, recovering ? maxStartupSteps : maxQueuedSteps)
        } else {
            this.reserve = lead < .012 * sampleRate ? maximumReserve
                : Math.max(minimumReserve, this.reserve - .025 * duration)
            if (lead < 0 && this.active) {
                const hold = this.active.at + samplesPerStep + holdSamples - currentFrame
                lead = Math.max(0, Math.min(hold, this.reserve - duration))
            }
        }

        // Меняется только интервал между состояниями физики. Частота синтеза и фазы источников не зависят от запаса.
        const error = this.reserve - lead
        const correction = Math.abs(error) < .006 * sampleRate ? 0
            : Math.max(-.15 * duration, Math.min(.10 * duration, .15 * error))
        this.origin = currentFrame + lead - offset
        for (let i = 0; i < message.frames.length; i++) {
            const step = first + i
            const at = Math.round(this.origin + step * samplesPerStep + correction * i / message.frames.length)
            this.queue.push({ at, step, frame: message.frames[i] })
        }
        this.origin += correction
    }

    private startupClocksDiverged(first: number, currentFrame: number) {
        if (this.origin === undefined) this.startup = { first, at: currentFrame, diverged: false }
        const startup = this.startup
        if (!startup) return false

        const steps = first - startup.first
        if (steps >= 2 * stepsPerSecond) {
            this.startup = undefined
            return false
        }
        // Коррекция очереди уже могла скрыть скачок. Сравниваем обе шкалы с первым пакетом.
        const drift = currentFrame - startup.at - steps * samplesPerStep
        if (Math.abs(drift) > .2 * sampleRate) startup.diverged = true
        return startup.diverged
    }

    private compressQueue(currentFrame: number, limit: number) {
        if (!this.queue.length) return 0

        // После остановки аудиочасов на старте несколько пакетов могут прийти в один блок.
        const start = Math.max(currentFrame, this.queue[0].at)
        const excess = this.queue.length - limit
        if (excess > 0) {
            this.queue.splice(0, excess)
            this.diagnostics.skipped += excess
        }

        const duration = Math.max(.10 * sampleRate, .2 * this.queue.length * samplesPerStep)
        for (let i = 0; i < this.queue.length; i++) {
            this.queue[i].at = start + Math.round(duration * i / this.queue.length)
        }
        return start + duration - currentFrame
    }

    silence() {
        this.outLeft = this.outRight = 0
    }

    private sample(now: number) {
        if (this.queue.length && this.queue[0].at <= now) {
            while (this.queue.length > 1 && this.queue[1].at <= now) {
                this.queue.shift()
                this.diagnostics.skipped++
            }
            this.active = this.queue.shift()!
            this.mixer.startStep(this.active.frame, this.active.step, this.inside)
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
        const present = elapsed < samplesPerStep + holdSamples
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

    process(currentFrame: number, left: Float32Array, right: Float32Array) {
        if (this.anchorPending && this.origin !== undefined && this.queue.length) {
            // При запуске узла время первой отрисовки блока может опередить приём пакета.
            const shift = Math.max(0, currentFrame + Math.round(this.reserve) - this.queue[0].at)
            this.origin += shift
            for (const frame of this.queue) frame.at += shift
            this.anchorPending = false
        }

        for (let i = 0; i < left.length; i++) {
            this.sample(currentFrame + i)
            left[i] = this.outLeft
            right[i] = this.outRight
        }

        if (currentFrame >= this.reportAt) {
            this.reportAt = currentFrame + sampleRate
            this.diagnostics.bufferedMs = this.queue.length * 1000 / stepsPerSecond
            return this.diagnostics
        }
    }
}
