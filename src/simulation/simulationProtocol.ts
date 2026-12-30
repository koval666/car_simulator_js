import type { TiltResponse } from '../input/tiltInput'
import type { LapSample } from '../timing/lapTrace'
import type { Electronics, VehicleSetup } from '../vehicle/setup'
import type { Frame } from '../audio/signals'
import type { PackedAudio } from '../audio/protocol'
import type { LapEvent, LapTimer } from '../timing/lapTimer'
import type { TrackPackage } from '../world/tracks/trackPackage'
import type { TrialReport } from '../scenarios/trials'
import type { TorqueRequest, TorqueResponse } from '../ffb/torqueWorker'
import type { PoseData, Instruments, captureForceContact } from './telemetry'
import type { DriveEvent, DriveSnapshot, OpponentPose, PairOptions } from '../multiplayer/types'
import type { HostReleased, RoomPerformance } from '../multiplayer/roomSession'
import type { GroupDisplay, GroupInput, GroupMessage, GroupSlot } from '../multiplayer/groupTypes'

export type TrackGeometry = Pick<TrackPackage, 'surface' | 'walls'> & Pick<TrackPackage['manifest'], 'materials' | 'course' | 'kerbs'> & { multiLevel?: boolean }
export type TrackStart = Pick<TrackPackage['manifest'], 'id' | 'physicsVersion' | 'start' | 'gridStart' | 'pitStarts'>
export type RoomDrive = { slot: GroupSlot, limit: number, pit: number, botLine?: Float32Array }
export type Multiplayer = Pick<PairOptions, 'role'>
    | { slot: GroupSlot, limit?: never }
    | RoomDrive

export type Mode =
    | { kind: 'drive', roll?: number, lift?: number, multiplayer?: Multiplayer }
    | { kind: 'replay' }
    | { kind: 'maneuver', index: number }
    | { kind: 'trial', lane: number, speed: number }

export type Selection = { mode: Mode, setup: VehicleSetup, track?: TrackStart }
export type Axes = { steering: number, throttle: number, brake: number, clutch: number, handbrake: number }
export type Input = {
    axes?: Axes
    steeringSource: 'keyboard' | 'touch' | 'tilt' | 'wheel' | 'gamepad'
    steeringAssist: boolean
    steeringGyro: boolean
    touchSmoothing?: 'drag' | 'release'
    rawAxis?: number | null
    tilt?: TiltResponse
    autoClutch: boolean
    autoShift: boolean
    restriction?: string
    liveForce?: boolean
    diagnostics: boolean
}

export type Button = { code: string, pressed: boolean }
export type Snapshot = { pose: PoseData, poseStep: number }
export type ChaseStep = {
    spanSteps: number
    orientation: number[]
    height: number
    velocity: number[]
    acceleration: number
}
export type Display = {
    replayElectronics?: Electronics
    pair?: { remote: OpponentPose | null, ghost: boolean, contacts: number, gap: number | null, ageMs: number | null }
    group?: GroupDisplay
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
    steeringNm?: number
    steeringInputMs?: number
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
    current: Snapshot & { step: number, dueMs: number, steering: number }
    instruments: Instruments
    acceleration: number[]
    lagMs: number
    stepMs: number
    recordedSteps: number
    first: number
    signals: Frame[]
    vibrationMasks: number[]
    chase: ChaseStep[]
}

export type PairMessage =
    | { type: 'pairSnapshot', snapshot: DriveSnapshot }
    | { type: 'pairEvent', event: DriveEvent }

export type TrackDayMessage = { type: 'trackDay', event: LapEvent }

export type Request =
    | GroupInput
    | PairMessage
    | { type: 'attachRoom', slot: GroupSlot, limit: number }
    | { type: 'lapInterrupted' }
    | { type: 'pairLink', connected: boolean, offsetMs: number }
    | ({ type: 'electronics' } & Electronics)
    | { type: 'playbackRate', rate: number }
    | { type: 'audio', port?: MessagePort }
    | { type: 'prepare', selection: Selection, geometry?: TrackGeometry }
    | { type: 'commit' | 'cancel' | 'stop' | 'received' }
    | { type: 'pause', menu: boolean }
    | { type: 'input' | 'resume' | 'singleStep', data: Input }
    | { type: 'button', data: Button }
    | { type: 'torque', data: TorqueRequest }

export type Interruption = {
    cause: 'lag' | 'input'
    stepCount: number
    avgStepMs?: number
    reason: string
    detectedMs: number
    lastInputMs: number
    inputAgeMs: number
    lagMs: number
    thresholdMs: number
    wheels?: ReturnType<LapTimer['countOutsideWheels']>
}

export type PackedDisplay = Omit<Display, 'signals'> & { signals: PackedAudio }

export type Response<SnapshotDisplay = Display> =
    | GroupMessage
    | HostReleased
    | PairMessage
    | TrackDayMessage
    | { type: 'adjustBots', delta: -1 | 1 }
    | { type: 'roomPerformance', sample: RoomPerformance }
    | { type: 'maneuvers', vehicleId: string, names: string[] }
    | { type: 'prepared' }
    | { type: 'ready', title: string, setup: VehicleSetup, surface?: 'split' | 'slippery', data: Display }
    | { type: 'snapshots', data: SnapshotDisplay, paused: boolean }
    | { type: 'state', paused: boolean, interruption?: Interruption }
    | { type: 'finished', result?: TrialReport }
    | { type: 'reset', continueDriving: boolean }
    | { type: 'error', reason: string }
    | { type: 'torque', data: TorqueResponse }

type Envelope = { generation: number, seq: number, timeMs: number }
export type ToSimulation = Request & Envelope
export type FromSimulation<SnapshotDisplay = Display> = Response<SnapshotDisplay> & Envelope & { request: number }
