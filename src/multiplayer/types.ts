import type { DriverProfile } from '../profile'

type Pose = { vehicleId: string, x: number, y: number, z: number, yaw: number, pitch: number, roll: number }
type State = Pose & { vx: number, vy: number, vz: number, spin: number }
type Controls = { steer: number, brake: boolean }

export type OpponentWheel = { omega: number, smoke: number }

export type OpponentPose = Pose & Controls & {
    generation: number
    speed: number
    wheels?: OpponentWheel[]
    ghost: boolean
    alpha: number
}

export type DriveSnapshot = State & Controls & {
    generation: number
    peerGeneration: number
    sequence: number
    step: number
    time: number
    flags: number
    decision: number
}

export type PairTrack = string
export type PairOptions = { role: 'host' | 'guest', room: string, track: PairTrack }

export type PairStats = {
    connected: boolean
    rttMs: number | null
    txHz: number
    rxHz: number
    dropped: number
    queueBytes: number
    bytes: number
}

export type PairCallbacks = PairOptions & {
    onStatus(message: string): void
    onReady(offsetMs: number): void
    onClock(offsetMs: number): void
    onSnapshot(snapshot: DriveSnapshot): void
    onEvent(event: DriveEvent): void
    onClose(reason: string, code?: 'initialConnectionFailed'): void
}

export type ProfileChannel = {
    readonly opponentProfile?: DriverProfile
    setDriverProfile(profile: DriverProfile): void
}

export type PairChannel = ProfileChannel & {
    sendSnapshot(snapshot: DriveSnapshot): void
    sendEvent(event: DriveEvent): void
    stats(): PairStats
    close(): void
}

type ContactEvent = {
    hostGeneration: number
    guestGeneration: number
    decision: number
    time: number
}

export type Response = {
    x: number
    y: number
    z: number
    vx: number
    vy: number
    vz: number
    spin: number
}

export type DriveClaim = ContactEvent & State & { type: 'claim' }
export type DriveDecision = ContactEvent & {
    type: 'decision'
    contacts: number
    accepted: boolean
    change: Response
}

export type DriveEvent =
    | { type: 'spawn', generation: number }
    | { type: 'stop', generation: number }
    | DriveClaim
    | DriveDecision
