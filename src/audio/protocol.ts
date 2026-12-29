import type { Frame } from './signals'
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
