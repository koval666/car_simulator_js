import type { Response } from '../../src/multiplayer/grSteps'

type Pose = { x: number, z: number, yaw: number }
type State = Pose & { vx: number, vz: number, spin: number }

export type DriveSnapshot = State & {
    generation: number
    peerGeneration: number
    sequence: number
    step: number
    time: number
    flags: number
    decision: number
}

type ContactEvent = {
    hostGeneration: number
    guestGeneration: number
    decision: number
    time: number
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

export type DriveInput = {
    type: 'input'
    throttle: number
    brake: number
    steer: number
    active: boolean
    time: number
}

export type DriveCommand =
    | { type: 'start', host: boolean, hz: 30 | 60 }
    | DriveInput
    | { type: 'reset' | 'resume' }
    | { type: 'link', connected: boolean, offsetMs: number }
    | { type: 'snapshot', snapshot: DriveSnapshot }
    | { type: 'event', event: DriveEvent }

export type DriveCar = Pose & { alpha: number, ghost: boolean }
export type DriveFrame = {
    type: 'frame'
    local: DriveCar
    remote: DriveCar | null
    speed: number
    gear: number
    rpm: number
    age: number
    step: number
    contacts: number
    gap: number
    lag: number
    stopped: boolean
}

export type DriveOutput =
    | DriveFrame
    | { type: 'log', text: string }
    | { type: 'snapshot', snapshot: DriveSnapshot }
    | { type: 'event', event: DriveEvent }

function identifier(value: number) {
    return Number.isInteger(value) && value >= 0 && value <= 0xffffffff
}

function bounded(value: number, limit: number) {
    return Number.isFinite(value) && Math.abs(value) <= limit
}

export function isDriveEvent(value: unknown): value is DriveEvent {
    if (!value || typeof value !== 'object') return false
    const event = value as DriveEvent
    if (event.type !== 'claim' && event.type !== 'decision') {
        return (event.type === 'spawn' || event.type === 'stop')
            && identifier(event.generation) && event.generation > 0
    }

    if (!identifier(event.hostGeneration) || !identifier(event.guestGeneration)
        || !identifier(event.decision) || !Number.isFinite(event.time)) return false
    if (event.type === 'claim') {
        return bounded(event.x, 1e6) && bounded(event.z, 1e6) && bounded(event.yaw, Math.PI)
            && bounded(event.vx, 200) && bounded(event.vz, 200) && bounded(event.spin, 200)
    }

    const delta = event.change
    return identifier(event.contacts) && typeof event.accepted === 'boolean'
        && !!delta && bounded(delta.x, 3) && bounded(delta.z, 3)
        && bounded(delta.vx, 200) && bounded(delta.vz, 200) && bounded(delta.spin, 200)
}
