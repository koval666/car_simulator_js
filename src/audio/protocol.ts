import type { Frame, SoundEvent, WheelSignal } from './signals'
import type { SoundProfile } from '../vehicle/profile'

export type Path = {
    left: number
    right: number
    shadow: number
    echoShadow: number
    echoLeft: number
    echoRight: number
    delay: number
}

export const audioPacketSteps = 6
export type AudioPacket = { first: number, frames: Frame[] }
export type PackedAudio = { values: Float64Array, events: SoundEvent[][] }
export type WorkletPacket = PackedAudio & { first: number }

const wheelCount = 4
const wheelValues = wheelCount * 13
export const audioFrameSize = 13 + wheelValues

export function packAudioFrames(frames: Frame[],
    values = new Float64Array(frames.length * audioFrameSize)): PackedAudio {

    const events: SoundEvent[][] = []
    let offset = 0
    let previousWheels: WheelSignal[] | undefined
    for (const frame of frames) {
        events.push(frame.events)
        values[offset++] = frame.rpm
        values[offset++] = frame.load
        values[offset++] = frame.throttle
        values[offset++] = Number(frame.firing)
        values[offset++] = frame.gear
        values[offset++] = frame.shaft
        values[offset++] = frame.input
        values[offset++] = frame.torque
        values[offset++] = frame.clutch
        values[offset++] = frame.differential
        values[offset++] = frame.speed
        values[offset++] = frame.scrape
        values[offset++] = frame.scrapedWheel

        if (frame.wheels === previousWheels) {
            const start = offset - audioFrameSize
            values.copyWithin(offset, start, start + wheelValues)
            offset += wheelValues
            continue
        }

        previousWheels = frame.wheels
        for (const wheel of frame.wheels) {
            values[offset++] = Number(wheel.contact)
            values[offset++] = wheel.speed
            values[offset++] = wheel.spin
            values[offset++] = wheel.rolling
            values[offset++] = wheel.slip
            values[offset++] = wheel.longitudinal
            values[offset++] = wheel.grip
            values[offset++] = wheel.rough
            values[offset++] = wheel.roughSlip
            values[offset++] = wheel.grass
            values[offset++] = wheel.gravel
            values[offset++] = wheel.looseSlip
            values[offset++] = wheel.damper
        }
    }
    return { values, events }
}

export function unpackAudioFrames({ values, events }: PackedAudio): Frame[] {
    const frames: Frame[] = []
    let offset = 0
    for (const stepEvents of events) {
        const wheels: WheelSignal[] = []
        frames.push({
            rpm: values[offset++],
            load: values[offset++],
            throttle: values[offset++],
            firing: !!values[offset++],
            gear: values[offset++],
            shaft: values[offset++],
            input: values[offset++],
            torque: values[offset++],
            clutch: values[offset++],
            differential: values[offset++],
            speed: values[offset++],
            scrape: values[offset++],
            scrapedWheel: values[offset++],
            wheels,
            events: stepEvents
        })

        for (let i = 0; i < wheelCount; i++) {
            wheels.push({
                contact: !!values[offset++],
                speed: values[offset++],
                spin: values[offset++],
                rolling: values[offset++],
                slip: values[offset++],
                longitudinal: values[offset++],
                grip: values[offset++],
                rough: values[offset++],
                roughSlip: values[offset++],
                grass: values[offset++],
                gravel: values[offset++],
                looseSlip: values[offset++],
                damper: values[offset++]
            })
        }
    }
    return frames
}

export type AudioView = { inside: boolean, paths: Path[], travel?: number }
export type WorkletView = AudioView & { kind: 'view', generation: number, source?: MessagePort }
export type WorkletOptions = { profile: SoundProfile, warmup: AudioPacket & AudioView }

export type AudioMessage =
    | { kind: 'settings', levels: number[] }
    | { kind: 'pause', generation: number }
    | { kind: 'reset', generation: number, profile?: SoundProfile }
    | ({ kind: 'frames', generation: number } & AudioPacket & AudioView)

export type Diagnostics = {
    underruns: number
    skipped: number
    limited: number
    peak: number
    monoPeak: number
    bufferedMs: number
}

export type AudioBlock = {
    generation: number
    steps: number
    sampleRate: number
    left: Float32Array<ArrayBuffer>
    right: Float32Array<ArrayBuffer>
}
