import type { Frame, SoundEvent, WheelSignal } from './signals'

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

function cycle(slope: number, edge: number) {
    const table = new Float32Array(tableSize + 1)
    for (let i = 0; i < tableSize; i++) {
        const angle = tau * i / tableSize
        let pulse = 0
        for (let order = 1; order <= 24; order++) {
            const ratio = order * (10000 / 30) / sampleRate
            const taper = clamp((.48 - ratio) / .08)
            pulse += taper * Math.sin(order * angle + edge * Math.log(order)) / (1 + (order / slope) ** 2)
        }
        table[i] = pulse
    }
    table[tableSize] = table[0]
    return table
}

const idle = cycle(1.8, -.45)
const drive = cycle(3.2, .22)
const coast = cycle(1.5, .8)
const variationGain = 5 * Math.sqrt(sampleRate / 44100)

function lookup(table: Float32Array, phase: number) {
    const pos = phase * tableSize
    const i = Math.floor(pos)
    return mix(table[i], table[i + 1], pos - i)
}

export class PowerSound {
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

    startStep(frame: Frame, step: number) {
        this.noise.seed(step, 4)
        this.gearbox.tune(frame.gear < 0 ? 620 + Math.abs(frame.input) * 2 : 430 + Math.abs(frame.input))
        this.finalDrive.tune((frame.torque < 0 ? 285 : 170) + Math.abs(frame.shaft) * 1.35)
    }

    sample(a: Frame, b: Frame, t: number) {
        const rpm = Math.abs(mix(a.rpm, b.rpm, t))
        const torque = mix(a.torque, b.torque, t)
        const gas = mix(a.throttle, b.throttle, t)
        this.load = envelope(this.load, mix(a.load, b.load, t))
        this.traction = envelope(this.traction, clamp(torque / 220))
        this.overrun = envelope(this.overrun, clamp(-torque / 36) * (1 - gas))
        this.firing = mix(this.firing, a.firing ? 1 : 0, attack)

        this.engine(rpm, gas)
        this.transmission(a, b, t, torque)
    }

    private engine(rpm: number, gas: number) {
        const rotation = clamp(rpm / 650)
        const speed = clamp(rpm / 7400)
        const driveLevel = this.load * (.4 + .6 * this.traction)
        this.phase += rpm / (120 * sampleRate)
        this.phase -= Math.floor(this.phase)
        const phase = this.phase * 4 % 1
        const crank = Math.sin(2 * tau * this.phase)
        const third = Math.sin(6 * tau * this.phase + .6)
        const cycleWave = Math.sin(tau * this.phase)
        const valves = Math.sin(8 * tau * this.phase + .6 * crank)
        const noise = this.noise.sample()
        this.variation = mix(this.variation, noise, fastRelease)
        const imbalance = .17 * crank + .21 * cycleWave + variationGain * this.variation
        const coastPulse = lookup(coast, phase)
        const drivePulse = lookup(drive, phase)
        const idlePulse = lookup(idle, phase) * (1 + .36 * clamp((1800 - rpm) / 900))
        const pressure = mix(idlePulse, drivePulse, driveLevel)
        const pulse = mix(pressure, coastPulse, this.overrun) * (1 + imbalance)
        const combustion = rotation * this.firing * (.043 + .033 * this.load + .04 * driveLevel) * pulse
        const pumping = .02 * rotation * this.overrun * coastPulse
        const exhaust = combustion + pumping + .046 * rotation * driveLevel * this.firing * third
        this.rear = .48 * exhaust + .62 * this.muffler.sample(exhaust) + .39 * this.pipe.sample(exhaust)

        const mechanical = rotation * (.009 + .043 * speed * speed)
        const braking = rotation * this.overrun * (.033 + .05 * speed)
        const valveNoise = rotation * (.008 + .067 * speed) * (1 + .54 * valves)
        const body = (.014 + .054 * driveLevel) * speed * cycleWave
        const growl = (braking + (.069 + .083 * speed) * rotation * driveLevel) * third * (1 + imbalance)
        this.front = body + growl + .38 * combustion + valveNoise * this.block.sample(noise)
            + mechanical * (.52 * crank + .38 * valves)

        const flowScale = .3 + .7 * speed
        this.flow = envelope(this.flow, rotation * gas * flowScale)
        this.steadyFlow = mix(this.steadyFlow, this.flow, release)
        const opening = Math.max(0, this.flow - this.steadyFlow)
        const intake = (.065 * this.flow + .068 * opening) * (1 + .42 * this.traction)
        const breath = this.noise.sample() * (1 + .32 * valves)
        const suction = (.16 + .46 * this.firing) * drivePulse * (1 + imbalance)
        const induction = intake * (suction + .6 * third + 1.42 * breath)
        this.intake = this.manifold.sample(induction) + .75 * this.induction.sample(induction)

        this.balanceEngineLevels(rpm, speed, driveLevel, this.flow / flowScale)
    }

    private balanceEngineLevels(rpm: number,
        speed: number,
        driveLevel: number,
        airflow: number) {

        const lowSpeed = clamp((2500 - rpm) / 1650)
        const speedWeight = speed * speed + lowSpeed
        const block = 1 + .15 * speedWeight + .8 * this.load
        const growl = 5 * driveLevel + (2.1 - .4 * speedWeight) * this.overrun
        const frontLevel = Math.hypot(block, growl, 1.3 * airflow)
        const exhaustLevel = 1 + .5 * this.load + 2.5 * driveLevel
            + (.3 * this.overrun - .1 - .35 * lowSpeed) * this.overrun
        const target = .62 + .18 * speed
        const frontGain = mix(1, 5.5 * target / frontLevel, this.firing)

        this.front *= frontGain
        this.intake *= frontGain
        this.rear *= mix(1, 4 * target / exhaustLevel, this.firing)
    }

    private transmission(a: Frame, b: Frame, t: number, torque: number) {
        const input = Math.abs(mix(a.input, b.input, t))
        const shaft = Math.abs(mix(a.shaft, b.shaft, t))
        this.gear = envelope(this.gear, a.gear === 0 ? 0 : clamp(input / 320) * (a.gear < 0 ? .54 : .18))
        this.axle = envelope(this.axle, clamp(shaft / 190) * (.048 + .18 * clamp(Math.abs(torque) / 230)))
        this.clutch = envelope(this.clutch, level(mix(a.clutch, b.clutch, t), 3000))
        this.locking = envelope(this.locking, level(mix(a.differential, b.differential, t), 900))
        this.center = this.gear * this.gearbox.sample(this.noise.sample())
            + .29 * this.clutch * this.friction.sample(this.noise.sample())
        this.differential = (this.axle + .26 * this.locking) * this.finalDrive.sample(this.noise.sample())
    }
}

export class WheelSound {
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
        this.surface.tune(56 + wheel.speed / .066)
        this.rough.tune(49 + wheel.speed / .15)
        this.damper.tune(wheel.damper > 0 ? 270 : 640)
        const pitch = (index < 2 ? 1060 : 845) + (index % 2) * 22
            + 1.3 * wheel.speed - 205 * wheel.longitudinal + this.noise.sample() * 18
        this.squeal.tune(pitch)
        this.harmonic.tune(1.97 * pitch)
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
        this.road = envelope(this.road, level(rolling * Math.max(0, 1 - rough - grass - gravel), 900))
        this.rumble = envelope(this.rumble, level(rolling * (rough + .55 * grass) + .3 * looseSlip, 630))
        this.gravel = envelope(this.gravel, level(curbSlip + 3 * rolling * gravel + looseSlip * gravel, 1600))
        this.slide = envelope(this.slide, level(slip, 1800))
        this.scream = envelope(this.scream,
            clamp((grip - .62) * 3) * clamp((speed - 1) / 5) * clamp((this.slide - .31) * 1.6))

        const texture = this.noise.sample()
        const road = .15 * this.surface.sample(texture) + .047 * this.tread.sample(texture)
        const rumble = this.rough.sample(this.noise.sample())
        const friction = this.noise.sample()
        const rasp = this.rub.sample(friction)
        const squeal = this.squeal.sample(friction) + .38 * this.harmonic.sample(friction)
        this.tyre = this.road * road + (.54 * this.rumble + .3 * this.gravel) * rumble
            + .19 * this.gravel * rasp + this.slide * (.14 * rasp + 1.24 * this.scream * squeal)
    }
}

export class AirSound {
    private readonly noise = new Noise()
    private readonly wind = new Resonator(455, .65)
    private readonly hiss = new Resonator(2400, 1.1)
    private readonly metal = new Resonator(1440, 2.8)
    private readonly grind = new Resonator(188, 2.1)
    private pressure = 0
    private scraping = 0
    scrape = 0
    air = 0

    startStep(step: number) {
        this.noise.seed(step, 5)
    }

    sample(a: Frame, b: Frame, t: number) {
        const v = mix(a.speed, b.speed, t)
        const pressure = .5 * 1.225 * v * v
        this.pressure = envelope(this.pressure, pressure / (pressure + 625))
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

export class ImpactSound {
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

    trigger(event: SoundEvent, step: number) {
        if (event.boost && this.strength > .00001) {
            this.strength = Math.min(.55, this.strength + impacts[event.kind][3] * event.level)
            return
        }

        const [tone, ring, seconds, gain] = impacts[event.kind]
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
