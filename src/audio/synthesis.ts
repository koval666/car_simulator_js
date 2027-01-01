import type { Frame, SoundEvent, WheelSignal } from './signals'
import type { SoundProfile, SpeedNoise, ToneCurve } from '../vehicle/profile'

// У Web Worker нет частоты устройства. Половина 48 кГц уменьшает нагрузку при резервном выводе.
export const sampleRate = (globalThis as { sampleRate?: number }).sampleRate ?? 24000

const tau = 2 * Math.PI
const attack = 1 - Math.exp(-1 / (.005 * sampleRate))
const release = 1 - Math.exp(-1 / (.04 * sampleRate))
const fastRelease = 1 - Math.exp(-1 / (.003 * sampleRate))

function clamp(x: number) {
    return Math.max(0, Math.min(1, x))
}

function mix(a: number, b: number, t: number) {
    return a + (b - a) * t
}

function level(power: number, reference: number) {
    return power > 0 ? Math.sqrt(power / (power + reference)) : 0
}

function envelope(y: number, x: number) {
    return mix(y, x, x > y ? attack : release)
}

class Noise {
    private state = 1

    seed(step: number, source: number) {
        this.state = Math.imul(step + 1, 0x9e3779b1) ^ Math.imul(source + 1, 0x7f4a7c15) || 1
    }

    sample() {
        let x = this.state
        x ^= x << 13
        x ^= x >>> 17
        x ^= x << 5
        this.state = x
        return x / 2147483648
    }
}

const pressureRate = 1 - Math.exp(-tau * 9 / sampleRate)
const pressureScale = Math.sqrt(12 / pressureRate)

class PressureFluctuation {
    private slow = 0
    private smooth = 0

    sample(noise: number) {
        this.slow = mix(this.slow, noise, pressureRate)
        this.smooth = mix(this.smooth, this.slow, pressureRate)
        const x = this.smooth * pressureScale
        return x / (1 + .1 * x * x)
    }
}

class Resonator {
    private low = 0
    private band = 0
    private g = 0
    private scale = 0
    private readonly damping: number

    constructor(frequency: number, q: number) {
        this.damping = 1 / q
        this.tune(frequency)
    }

    tune(frequency: number) {
        this.g = Math.tan(Math.PI * Math.min(.4, frequency / sampleRate))
        this.scale = 1 / (1 + this.g * (this.g + this.damping))
    }

    sample(x: number) {
        const band = this.scale * (this.band + this.g * (x - this.low))
        const low = this.low + this.g * band
        this.band = 2 * band - this.band
        this.low = 2 * low - this.low
        return band * this.damping
    }
}

const tableSize = 2048

export function createSynthesis(sound: SoundProfile) {
    const { cylinders, idleRpm, revLimit, driveTorque, coastTorque, rolling, skids, wind } = sound

    function harmonicTaper(order: number) {
        const ratio = order * (1.35 * revLimit * cylinders / 120) / sampleRate
        return clamp((.48 - ratio) / .08)
    }

    function cycle(slope: number,
        edge: number,
        harmonics: readonly number[],
        weights?: readonly number[]) {
        const table = new Float32Array(tableSize + 1)
        for (let i = 0; i < tableSize; i++) {
            const angle = tau * i / tableSize
            let pulse = 0
            for (let order = 1; order <= 24; order++) {
                const taper = harmonicTaper(order)
                const weight = (harmonics[order - 1] ?? 1) * (weights?.[order - 1] ?? 1)
                pulse += weight * taper * Math.sin(order * angle + edge * Math.log(order)) / (1 + (order / slope) ** 2)
            }
            table[i] = pulse
        }
        table[tableSize] = table[0]
        return table
    }

    const driveEdge = .22

    function pulses(weights?: readonly number[]) {
        return {
            idle: cycle(1.8, -.45, sound.idleHarmonics, weights),
            drive: cycle(3.2, driveEdge, sound.driveHarmonics, weights),
            coast: cycle(1.5, .8, sound.coastHarmonics, weights)
        }
    }

    const { idle, drive, coast } = pulses()
    const variationGain = 5 * Math.sqrt(sampleRate / 44100)

    function driveHarmonic(order: number) {
        const table = new Float32Array(tableSize + 1)
        const taper = harmonicTaper(order)
        const offset = driveEdge * Math.log(order)
        for (let i = 0; i < tableSize; i++) table[i] = taper * Math.sin(order * tau * i / tableSize + offset)
        table[tableSize] = table[0]
        return table
    }

    const engineOrders = [sound.exterior, sound.cabin].some(view =>
        view.drive.some(point => point.length === 7) || view.coast.some(point => point.length === 7))
        ? { firing: driveHarmonic(1), second: driveHarmonic(2) } : undefined

    function hasHalfOrders(points: ToneCurve) {
        return points.some(point => point.length === 6)
    }

    const exhaustHalfOrders = hasHalfOrders(sound.exhaustDrive) || hasHalfOrders(sound.exhaustCoast)
    const halfOrders = exhaustHalfOrders || [sound.exterior.drive, sound.exterior.coast,
        sound.cabin.drive, sound.cabin.coast].some(hasHalfOrders)
    const halfTaper = harmonicTaper(.5)
    const thirdHalfTaper = harmonicTaper(1.5)

    function outletPulses() {
        const weights = [.56, .97, .92]
        for (let order = 4; order <= 24; order++) weights.push(1 / Math.sqrt(1 + (order / 11) ** 2))
        return pulses(weights)
    }

    const outlet = exhaustHalfOrders ? outletPulses() : undefined

    function lookup(table: Float32Array, i: number, t: number) {
        return mix(table[i], table[i + 1], t)
    }

    class Tone {
        gain = 1
        brightness = 1
        sideband = 1
        firing = 0
        neighbor = 1
        second = 0
        half = 0
        thirdHalf = 0

        read(points: ToneCurve, rpm: number) {
            if (!points.length) {
                this.gain = this.brightness = 1
                this.sideband = halfOrders ? 0 : 1
                this.half = this.thirdHalf = 0
                this.firing = this.second = 0
                this.neighbor = 1
                return
            }
            let i = 0
            while (i + 1 < points.length && points[i + 1][0] < rpm) i++
            const a = points[i]
            const b = points[i + 1]
            const t = b ? clamp((rpm - a[0]) / (b[0] - a[0])) : 0
            this.gain = b ? mix(a[1], b[1], t) : a[1]
            this.brightness = b ? mix(a[2], b[2], t) : a[2]
            this.sideband = b ? mix(a[3], b[3], t) : a[3]
            if (engineOrders) {
                this.firing = mix(a.length === 7 ? a[4] : 0, b?.length === 7 ? b[4] : 0, t)
                this.neighbor = mix(a.length === 7 ? a[5] : 1, b?.length === 7 ? b[5] : 1, t)
                this.second = mix(a[6] ?? 0, b?.[6] ?? 0, t)
            }
            if (halfOrders) {
                this.half = mix(a.length === 6 ? a[4] : 0, b?.length === 6 ? b[4] : 0, t)
                this.thirdHalf = mix(a.length === 6 ? a[5] : 0, b?.length === 6 ? b[5] : 0, t)
            }
        }
    }

    class EngineMix {
        private readonly on = new Tone()
        private readonly off = new Tone()
        gain = 1
        intake = 1
        half = 0
        thirdHalf = 0
        sideband = halfOrders ? 0 : 1
        firing = 0
        neighbor = 1
        second = 0
        exhaust = 1
        pipe = .39
        exhaustSideband = halfOrders ? 0 : 1
        exhaustHalf = 0
        exhaustThirdHalf = 0

        update(frame: Frame, inside: boolean) {
            const view = inside ? sound.cabin : sound.exterior
            const rpm = Math.abs(frame.rpm)
            const gas = clamp(frame.load)
            const on = gas ** view.driveGamma
            const blend = on / (on + (1 - gas) ** view.coastGamma)
            this.on.read(view.drive, rpm)
            this.off.read(view.coast, rpm)
            const level = view.gain * mix(this.off.gain, this.on.gain, blend)
            this.gain = mix(this.gain, level, .1)
            this.intake = mix(this.intake, level * mix(this.off.brightness, this.on.brightness, blend), .1)
            this.sideband = mix(this.sideband, mix(this.off.sideband, this.on.sideband, blend), .1)
            if (engineOrders) {
                const firing = mix(this.firing, mix(this.off.firing, this.on.firing, blend), .1)
                const neighbor = mix(this.neighbor, mix(this.off.neighbor, this.on.neighbor, blend), .1)
                const second = mix(this.second, mix(this.off.second, this.on.second, blend), .1)
                const norm = Math.hypot(firing, neighbor, second)
                this.firing = firing / norm
                this.neighbor = neighbor / norm
                this.second = second / norm
            }
            if (halfOrders) {
                this.half = mix(this.half, mix(this.off.half, this.on.half, blend), .1)
                this.thirdHalf = mix(this.thirdHalf, mix(this.off.thirdHalf, this.on.thirdHalf, blend), .1)
            }
            if (!sound.exhaustDrive.length && !sound.exhaustCoast.length) {
                this.exhaust = this.gain
                this.exhaustSideband = this.sideband
                this.exhaustHalf = this.half
                this.exhaustThirdHalf = this.thirdHalf
                return
            }
            this.on.read(sound.exhaustDrive, rpm)
            this.off.read(sound.exhaustCoast, rpm)
            this.exhaust = mix(this.exhaust, view.gain * mix(this.off.gain, this.on.gain, blend), .1)
            this.pipe = mix(this.pipe, .39 * mix(this.off.brightness, this.on.brightness, blend), .1)
            this.exhaustSideband = mix(this.exhaustSideband, mix(this.off.sideband, this.on.sideband, blend), .1)
            if (halfOrders) {
                this.exhaustHalf = mix(this.exhaustHalf, mix(this.off.half, this.on.half, blend), .1)
                this.exhaustThirdHalf = mix(this.exhaustThirdHalf, mix(this.off.thirdHalf, this.on.thirdHalf, blend), .1)
            }
        }
    }

    class OutletPressure {
        private readonly noise = new Noise()
        private readonly pulseDelay = new PressureFluctuation()
        private readonly bankDelay = new PressureFluctuation()
        private outside = 0
        private exteriorMix = 0
        private previousPhase = 1
        private lastStrength = 0
        private strength = 0
        private lastOffset = 0
        private offset = 0
        blend = 0
        pulseGain = 1
        bankGain = 1
        bankShift = 0
        phase = 0

        constructor(readonly tables: ReturnType<typeof pulses>) {}

        startStep(step: number, inside: boolean) {
            this.outside = inside ? 0 : 1
            this.noise.seed(step, 6)
        }

        sample(phase: number, speed: number) {
            this.exteriorMix = mix(this.exteriorMix, this.outside, attack)
            if (this.exteriorMix < 1e-6) this.exteriorMix = 0
            const high = clamp((speed - .4) / .25)
            this.blend = this.exteriorMix * high * high * (3 - 2 * high)

            if (phase < this.previousPhase) {
                this.lastStrength = this.strength
                this.lastOffset = this.offset
                this.strength = this.noise.sample()
                this.offset = this.noise.sample()
            }
            this.previousPhase = phase
            const t = phase * phase * (3 - 2 * phase)
            const strength = mix(this.lastStrength, this.strength, t)
            const offset = mix(this.lastOffset, this.offset, t)
            const delay = this.pulseDelay.sample(this.noise.sample())
            const shift = this.bankDelay.sample(this.noise.sample())

            this.pulseGain = 1 + this.blend * (.55 * strength - .28 * clamp((.9 - speed) / .25))
            this.bankGain = 1 + this.blend * (.43 * offset + .15 * delay)
            this.bankShift = this.blend * (.45 * shift + .34 * strength)
            const shifted = phase + this.blend * (.39 * delay / tau + .048 * offset)
            this.phase = shifted - Math.floor(shifted)
            return this.blend > 0 ? this : undefined
        }
    }

    class PowerSound {
        private readonly tone = new EngineMix()
        private readonly outletPressure = outlet ? new OutletPressure(outlet) : undefined
        private readonly noise = new Noise()
        private readonly manifold = new Resonator(480, 2.1)
        private readonly induction = new Resonator(830, 1.6)
        private readonly block = new Resonator(2850, 1.3)
        private readonly muffler = new Resonator(119, 1.8)
        private readonly pipe = new Resonator(297, 2)
        private readonly gearbox = new Resonator(1220, 3)
        private readonly finalDrive = new Resonator(550, 1.7)
        private readonly friction = new Resonator(235, 1.7)
        private phase = 0
        private load = 0
        private traction = 0
        private firing = 0
        private flow = 0
        private steadyFlow = 0
        private overrun = 0
        private variation = 0
        private clutch = 0
        private locking = 0
        private gear = 0
        private axle = 0
        front = 0
        intake = 0
        rear = 0
        center = 0
        differential = 0

        startStep(frame: Frame, step: number, inside: boolean) {
            this.tone.update(frame, inside)
            this.noise.seed(step, 4)
            this.outletPressure?.startStep(step, inside)
            this.gearbox.tune(frame.gear < 0 ? 620 + Math.abs(frame.input) * 2 : 430 + Math.abs(frame.input))
            this.finalDrive.tune((frame.torque < 0 ? 285 : 170) + Math.abs(frame.shaft) * 1.35)
        }

        sample(a: Frame, b: Frame, t: number) {
            const rpm = Math.abs(mix(a.rpm, b.rpm, t))
            const torque = mix(a.torque, b.torque, t)
            const gas = mix(a.throttle, b.throttle, t)
            this.load = envelope(this.load, mix(a.load, b.load, t))
            this.traction = envelope(this.traction, clamp(torque / driveTorque))
            this.overrun = envelope(this.overrun, clamp(-torque / coastTorque) * (1 - gas))
            this.firing = mix(this.firing, a.firing ? 1 : 0, attack)

            this.engine(rpm, gas)
            this.transmission(a, b, t, torque)
        }

        private engine(rpm: number, gas: number) {
            const rotation = clamp(rpm / (.765 * idleRpm))
            const speed = clamp(rpm / revLimit)
            const driveLevel = this.load * (.4 + .6 * this.traction)
            this.phase += rpm / (120 * sampleRate)
            this.phase -= Math.floor(this.phase)
            const phase = this.phase * cylinders % 1
            const crank = Math.sin(2 * tau * this.phase)
            const sideband = Math.sin((cylinders + 2) * tau * this.phase + .6)
            const cycleWave = Math.sin(tau * this.phase)
            const valves = Math.sin(2 * cylinders * tau * this.phase + .6 * crank)
            const noise = this.noise.sample()
            this.variation = mix(this.variation, noise, fastRelease)
            const imbalance = .17 * crank + .21 * cycleWave + variationGain * this.variation

            const waves = this.outletPressure?.sample(phase, speed)
            const pos = (waves?.phase ?? phase) * tableSize
            const i = Math.floor(pos)
            const t = pos - i
            let coastPulse = lookup(coast, i, t)
            let drivePulse = lookup(drive, i, t)
            let idlePulse = lookup(idle, i, t) * (1 + .36 * clamp(2 - rpm / (1.06 * idleRpm)))
            if (waves) {
                const { tables, pulseGain, blend } = waves
                coastPulse = pulseGain * mix(coastPulse, lookup(tables.coast, i, t), blend)
                drivePulse = pulseGain * mix(drivePulse, lookup(tables.drive, i, t), blend)
                idlePulse = pulseGain * mix(idlePulse, lookup(tables.idle, i, t), blend)
            }

            const engineTone = engineOrders ? this.tone.firing * lookup(engineOrders.firing, i, t)
                + this.tone.neighbor * sideband + this.tone.second * lookup(engineOrders.second, i, t) : sideband
            const bankShift = waves?.bankShift ?? 0
            const bankGain = waves?.bankGain ?? 1
            const half = halfOrders ? Math.sin(.5 * cylinders * tau * this.phase + bankShift) * halfTaper * bankGain : 0
            const thirdHalf = halfOrders ? Math.sin(1.5 * cylinders * tau * this.phase + 2 * bankShift) * thirdHalfTaper : 0
            const measuredTone = this.tone.half * half + this.tone.thirdHalf * thirdHalf
            let exhaustTone = this.tone.exhaustHalf * half + this.tone.exhaustThirdHalf * thirdHalf
            if (waves) {
                const third = Math.sin(3 * tau * this.phase)
                const body = .335 * crank + .16 * third + .31 * thirdHalf
                const unevenness = .22 * crank + .22 * cycleWave + .27 * third - .11
                exhaustTone += waves.blend * this.tone.exhaustHalf * (body + half * unevenness)
            }

            const pressure = mix(idlePulse, drivePulse, driveLevel)
            const pulse = mix(pressure, coastPulse, this.overrun) * (1 + imbalance)
            const combustion = rotation * this.firing * (.043 + .033 * this.load + .04 * driveLevel) * pulse
            const pumping = .02 * rotation * this.overrun * coastPulse
            const exhaust = combustion + pumping + .046 * rotation * driveLevel * this.firing * sideband * this.tone.exhaustSideband
                + rotation * (.1 * driveLevel * this.firing + .05 * this.overrun) * exhaustTone * (1 + imbalance)
            this.rear = .48 * exhaust + .62 * this.muffler.sample(exhaust) + this.tone.pipe * this.pipe.sample(exhaust)

            const mechanical = rotation * (.009 + .043 * speed * speed)
            const braking = rotation * this.overrun * (.033 + .05 * speed)
            const valveNoise = rotation * (.008 + .067 * speed) * (1 + .54 * valves)
            const body = (.014 + .054 * driveLevel) * speed * cycleWave
            const growlLevel = braking + (.069 + .083 * speed) * rotation * driveLevel
            const growl = (growlLevel * engineTone * this.tone.sideband + growlLevel * measuredTone) * (1 + imbalance)
            this.front = body + growl + .38 * combustion + valveNoise * this.block.sample(noise)
                + mechanical * (.52 * crank + .38 * valves)

            const flowScale = .3 + .7 * speed
            this.flow = envelope(this.flow, rotation * gas * flowScale)
            this.steadyFlow = mix(this.steadyFlow, this.flow, release)
            const opening = Math.max(0, this.flow - this.steadyFlow)
            const intake = (.065 * this.flow + .068 * opening) * (1 + .42 * this.traction)
            const breath = this.noise.sample() * (1 + .32 * valves)
            const suction = (.16 + .46 * this.firing) * drivePulse * (1 + imbalance)
            const intakeTone = halfOrders ? engineTone * this.tone.sideband + measuredTone : engineTone
            const induction = intake * (suction + .6 * intakeTone + 1.42 * breath)
            this.intake = this.manifold.sample(induction) + .75 * this.induction.sample(induction)

            this.balanceEngineLevels(rpm, speed, driveLevel, this.flow / flowScale)
        }

        private balanceEngineLevels(rpm: number,
            speed: number,
            driveLevel: number,
            airflow: number) {

            const lowSpeed = clamp((3 * idleRpm - rpm) / (2 * idleRpm))
            const speedWeight = speed * speed + lowSpeed
            const block = 1 + .15 * speedWeight + .8 * this.load
            const growl = 5 * driveLevel + (2.1 - .4 * speedWeight) * this.overrun
            const frontLevel = Math.hypot(block, growl, 1.3 * airflow)
            const exhaustLevel = 1 + .5 * this.load + 2.5 * driveLevel
                + (.3 * this.overrun - .1 - .35 * lowSpeed) * this.overrun
            const target = .62 + .18 * speed
            const frontGain = mix(1, 5.5 * target / frontLevel, this.firing)

            this.front *= frontGain * this.tone.gain
            this.intake *= frontGain * this.tone.intake
            this.rear *= mix(1, 4 * target / exhaustLevel, this.firing) * this.tone.exhaust
        }

        private transmission(a: Frame, b: Frame, t: number, torque: number) {
            const input = Math.abs(mix(a.input, b.input, t))
            const shaft = Math.abs(mix(a.shaft, b.shaft, t))
            this.gear = envelope(this.gear, a.gear === 0 ? 0 : clamp(input / 320) * (a.gear < 0 ? .54 : .18))
            this.axle = envelope(this.axle, clamp(shaft / 190) * (.048 + .18 * clamp(Math.abs(torque) / driveTorque)))
            this.clutch = envelope(this.clutch, level(mix(a.clutch, b.clutch, t), 3000))
            this.locking = envelope(this.locking, level(mix(a.differential, b.differential, t), 900))
            this.center = this.gear * this.gearbox.sample(this.noise.sample())
                + .29 * this.clutch * this.friction.sample(this.noise.sample())
            this.differential = (this.axle + .26 * this.locking) * this.finalDrive.sample(this.noise.sample())
        }
    }

    function noiseGain(profile: SpeedNoise, kmh: number) {
        return profile.gain * clamp(kmh * (profile.linear + profile.quadratic * kmh))
    }

    function noisePitch(profile: SpeedNoise, kmh: number) {
        return Math.max(.25, Math.min(3, 1 + profile.pitchGain * (kmh / profile.pitchReference - 1)))
    }

    const skidEntry = skids?.entry ?? .62
    const skidGain = 1.24 * (skids?.gain ?? 1)

    class WheelSound {
        private roadGain = 1
        private readonly noise = new Noise()
        private readonly surface = new Resonator(260, .84)
        private readonly tread = new Resonator(1140, 1)
        private readonly rough = new Resonator(130, 1.45)
        private readonly rub = new Resonator(1680, 1.1)
        private readonly squeal = new Resonator(960, 31)
        private readonly harmonic = new Resonator(1950, 22)
        private readonly damper = new Resonator(370, 1.2)
        private road = 0
        private rumble = 0
        private slide = 0
        private gravel = 0
        private scream = 0
        private suspension = 0
        tyre = 0
        shock = 0

        startStep(wheel: WheelSignal, index: number, step: number) {
            this.noise.seed(step, index)
            const kmh = wheel.speed * 3.6
            if (rolling) this.roadGain = noiseGain(rolling, kmh)
            this.surface.tune((56 + wheel.speed / .066) * (rolling ? noisePitch(rolling, kmh) : 1))
            this.rough.tune(49 + wheel.speed / .15)
            this.damper.tune(wheel.damper > 0 ? 270 : 640)
            const pitch = (index < 2 ? 1060 : 845) + (index % 2) * 22
                + 1.3 * wheel.speed - 205 * wheel.longitudinal + this.noise.sample() * 18
            const frequency = skids ? pitch * (skids.pitch + skids.pitchGain * wheel.grip) / .55 : pitch
            this.squeal.tune(frequency)
            this.harmonic.tune(1.97 * frequency)
        }

        sample(a: WheelSignal, b: WheelSignal, t: number) {
            const power = mix(a.damper, b.damper, t)
            this.suspension = envelope(this.suspension, level(Math.abs(power), 260))
            this.shock = .22 * this.suspension * this.damper.sample(this.noise.sample())

            if (!a.contact) {
                this.road = this.rumble = this.slide = this.gravel = this.scream = 0
                this.tyre *= 1 - fastRelease
                return
            }

            const rolling = mix(a.rolling, b.rolling, t)
            const rough = mix(a.rough, b.rough, t)
            const curbSlip = mix(a.roughSlip, b.roughSlip, t)
            const looseSlip = mix(a.looseSlip, b.looseSlip, t)
            const grass = mix(a.grass, b.grass, t)
            const gravel = mix(a.gravel, b.gravel, t)
            const slip = Math.max(0, mix(a.slip, b.slip, t) - curbSlip - looseSlip)
            const speed = Math.max(mix(a.speed, b.speed, t), mix(a.spin, b.spin, t))
            const grip = mix(a.grip, b.grip, t)
            this.road = envelope(this.road, this.roadGain * level(rolling * Math.max(0, 1 - rough - grass - gravel), 900))
            this.rumble = envelope(this.rumble, level(rolling * (rough + .55 * grass) + .3 * looseSlip, 630))
            this.gravel = envelope(this.gravel, level(curbSlip + 3 * rolling * gravel + looseSlip * gravel, 1600))
            this.slide = envelope(this.slide, level(slip, 1800))
            this.scream = envelope(this.scream,
                clamp((grip - skidEntry) * 3) * clamp((speed - 1) / 5) * clamp((this.slide - .31) * 1.6))

            const texture = this.noise.sample()
            const road = .15 * this.surface.sample(texture) + .047 * this.tread.sample(texture)
            const rumble = this.rough.sample(this.noise.sample())
            const friction = this.noise.sample()
            const rasp = this.rub.sample(friction)
            const squeal = this.squeal.sample(friction) + .38 * this.harmonic.sample(friction)
            this.tyre = this.road * road + (.54 * this.rumble + .3 * this.gravel) * rumble
                + .19 * this.gravel * rasp + this.slide * (.14 * rasp + skidGain * this.scream * squeal)
        }
    }

    class AirSound {
        private windGain = 1
        private readonly noise = new Noise()
        private readonly wind = new Resonator(455, .65)
        private readonly hiss = new Resonator(2400, 1.1)
        private readonly metal = new Resonator(1440, 2.8)
        private readonly grind = new Resonator(188, 2.1)
        private pressure = 0
        private scraping = 0
        scrape = 0
        air = 0

        startStep(step: number, speed: number) {
            this.noise.seed(step, 5)
            if (wind) {
                this.windGain = noiseGain(wind, speed * 3.6)
                this.wind.tune(455 * noisePitch(wind, speed * 3.6))
            }
        }

        sample(a: Frame, b: Frame, t: number) {
            const v = mix(a.speed, b.speed, t)
            const pressure = .5 * 1.225 * v * v
            this.pressure = envelope(this.pressure, this.windGain * pressure / (pressure + 625))
            this.scraping = envelope(this.scraping, level(mix(a.scrape, b.scrape, t), 30000))
            this.air = this.pressure * (.48 * this.wind.sample(this.noise.sample())
                + .082 * this.hiss.sample(this.noise.sample()))
            const noise = this.noise.sample()
            this.scrape = this.scraping * (.43 * this.metal.sample(noise) + .88 * this.grind.sample(noise))
        }
    }

    const impacts = {
        shift: [360, 1470, .025, .12],
        lash: [128, 510, .049, .19],
        impact: [73, 157, .086, .34],
        stop: [95, 342, .064, .33],
        wall: [68, 480, .14, .54]
    }

    class ImpactSound {
        private readonly noise = new Noise()
        private phase = 0
        private tone = 0
        private ring = 0
        private strength = 0
        private decay = 0
        private tail = 0
        private previous = 0

        silence() {
            this.strength = this.previous = 0
        }

        trigger(event: SoundEvent, step: number, inside: boolean) {
            const settings = event.kind === 'backfire'
                ? (inside ? sound.backfire?.cabin : sound.backfire?.exterior)
                : impacts[event.kind]
            if (!settings) return
            if (event.boost && this.strength > .00001) {
                this.strength = Math.min(.55, this.strength + settings[3] * event.level)
                return
            }

            const [tone, ring, seconds, gain] = settings
            this.noise.seed(step, event.wheel + 7)
            const variation = 1 + .08 * this.noise.sample()
            this.tone = tone * variation
            this.ring = ring * variation
            this.strength = event.level * gain
            this.decay = Math.exp(-1 / (sampleRate * seconds))
            this.phase = 0
            this.tail = this.previous
        }

        sample() {
            if (this.strength < .00001) return 0
            const phase = this.phase
            this.phase += tau / sampleRate
            const attack = Math.exp(-phase * 13)
            const body = Math.sin(phase * this.tone)
            const ring = Math.sin(phase * this.ring)
            const strike = attack * (.65 * ring + .49 * this.noise.sample())
            this.previous = this.tail * attack + this.strength * (body + strike)
            this.strength *= this.decay
            return this.previous
        }
    }

    return { PowerSound, WheelSound, AirSound, ImpactSound }
}
