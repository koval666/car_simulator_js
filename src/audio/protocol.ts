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

export type AudioMessage =
    | { kind: 'settings', levels: number[] }
    | { kind: 'pause', generation: number }
    | { kind: 'reset', generation: number, profile?: SoundProfile }
    | { kind: 'frames', generation: number, first: number, frames: Frame[], inside: boolean, paths: Path[], travel?: number }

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
