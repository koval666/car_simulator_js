import type { TiltResponse } from '../input/tiltInput'
import type { LapSample } from '../timing/lapTrace'
import type { VehicleSetup } from '../vehicle/setup'
import type { Frame } from '../audio/signals'
import type { LapTimer } from '../timing/lapTimer'
import type { TrackPackage } from '../world/tracks/trackPackage'
import type { TrialReport } from '../scenarios/trials'
import type { TorqueRequest, TorqueResponse } from '../ffb/torqueWorker'
import type { PoseData, Instruments, captureForceContact } from './telemetry'

export type TrackGeometry = Pick<TrackPackage, 'surface' | 'walls'> & Pick<TrackPackage['manifest'], 'materials' | 'course' | 'kerbs'>
export type TrackStart = Pick<TrackPackage['manifest'], 'id' | 'physicsVersion' | 'start'>

export type Mode =
    | { kind: 'drive', roll?: number, lift?: number }
    | { kind: 'replay' }
    | { kind: 'maneuver', index: number }
    | { kind: 'trial', lane: number, speed: number }

export type Selection = { mode: Mode, setup: VehicleSetup, track?: TrackStart }
export type Axes = { steering: number, throttle: number, brake: number, clutch: number, handbrake: number }
export type Input = {
    axes?: Axes
    steeringSource: 'keyboard' | 'touch' | 'tilt' | 'wheel'
    steeringAssist: boolean
    steeringGyro: boolean
    rawAxis: number | null
    tilt?: TiltResponse
    autoClutch: boolean
    autoShift: boolean
    restriction?: string
    polled: boolean
    liveForce?: boolean
    diagnostics: boolean
}

export type Button = { code: string, pressed: boolean }
export type Snapshot = { pose: PoseData, step: number, dueMs: number }
export type ChaseStep = { orientation: number[], height: number, velocity: number[], acceleration: number }
export type Display = {
    playbackRate: number
    completedLap?: LapSample[]
    distance: number
    results?: ReturnType<LapTimer['takeResults']>
    timing?: ReturnType<LapTimer['snapshot']>
    forceTiming?: {
        completedMs: number
        previousAckMs?: number
        blockedStep?: number
    }
    steeringNm: number
    steeringInputMs: number
    forceDetails?: {
        left: ReturnType<typeof captureForceContact>
        right: ReturnType<typeof captureForceContact>
        rearSlipRad: number[]
        rearUtilization: number[]
        speedMps: number
        yawRadPerSec: number
        lateralMps2: number
        axis: number | null
    }
    previous: Snapshot
    current: Snapshot
    instruments: Instruments
    acceleration: number[]
    lagMs: number
    stepMs: number
    recordedSteps: number
    first: number
    signals: Frame[]
    chase: ChaseStep[]
}

export type Request =
    | { type: 'playbackRate', rate: number }
    | { type: 'prepare', selection: Selection, geometry?: TrackGeometry }
    | { type: 'commit' | 'cancel' | 'pause' | 'stop' | 'received' }
    | { type: 'input' | 'resume' | 'singleStep', data: Input }
    | { type: 'button', data: Button }
    | { type: 'torque', data: TorqueRequest }

export type Interruption = {
    reason: string
    detectedMs: number
    lastInputMs: number
    inputAgeMs: number
    lagMs: number
    thresholdMs: number
    wheels?: ReturnType<LapTimer['countOutsideWheels']>
}

export type Response =
    | { type: 'maneuvers', names: string[] }
    | { type: 'prepared' }
    | { type: 'ready', title: string, setup: VehicleSetup, surface?: 'split' | 'slippery', data: Display }
    | { type: 'snapshots', data: Display, paused: boolean }
    | { type: 'state', paused: boolean, interruption?: Interruption }
    | { type: 'finished', result?: TrialReport }
    | { type: 'reset' }
    | { type: 'error', reason: string }
    | { type: 'torque', data: TorqueResponse }

type Envelope = { generation: number, seq: number, timeMs: number }
export type ToSimulation = Request & Envelope
export type FromSimulation = Response & Envelope & { request: number }
