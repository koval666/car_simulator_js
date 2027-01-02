import type { CompletedLap } from '../timing/lapTimer'
import type { BotState } from './botDrive'
import type { DriveSnapshot, OpponentPose, PairCallbacks, PairStats, PairTrack, ProfileChannel, Response } from './types'

export const trioSlots = [0, 1, 2] as const
export const slots = [...trioSlots, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15] as const
export const maxRoomSize = slots.length
export const botFadeMs = 400

export type GroupSlot = typeof slots[number]
export type GroupOptions = { slot: GroupSlot, room: string, track: PairTrack }
export type GroupStats = PairStats & {
    host: GroupSlot
    peers: number
    via?: GroupSlot
    snapshotVia?: GroupSlot
    snapshotRelays?: { peer: GroupSlot, via: GroupSlot }[]
    recovering?: boolean
    controlLossPct?: number | null
    txBytesPerSecond?: number | null
    rxBytesPerSecond?: number | null
}

export function pairIndex(a: number, b: number) {
    const upper = Math.max(a, b)
    return upper * (upper - 1) / 2 + Math.min(a, b)
}

export const pairs = slots.flatMap(b => slots.slice(0, b).map(a => ({ a, b, index: pairIndex(a, b) })))
export type GroupPair = typeof pairs[number]

export type GroupCallbacks = GroupOptions & {
    peer: GroupSlot
    onStatus(message: string): void
    onReady(offsetMs: number): void
    onClock(offsetMs: number): void
    onSnapshot(snapshot: GroupSnapshot): void
    onEvent(event: GroupSignal): void
    onClose: PairCallbacks['onClose']
}

export type GroupChannel = ProfileChannel & {
    sendSnapshot(snapshot: GroupSnapshot): void
    sendEvent(event: GroupSignal): void
    stats(): PairStats
    close(): void
}

export type GroupSnapshot = Omit<DriveSnapshot, 'peerGeneration'> & {
    slot: GroupSlot
    host: GroupSlot
    paused: boolean
    forwarded: boolean
    occupant: number
    epoch: number
    hz: number
    wheelMotion: number
    generations: number[]
    grants: number[]
}

export type GroupDecision = {
    type: 'impact'
    slot: GroupSlot
    time: number
    decision: number
    recipient: GroupSlot
    generation: number
    hostGeneration: number
    change: Response
    contacts: {
        peer: GroupSlot
        generation: number
        grant: number
        started: boolean
        single?: Response
    }[]
}

export type GroupEvent = GroupDecision | { type: 'stop', slot: GroupSlot, generation: number }
export type GroupSignal = GroupEvent | { type: 'transfer', slot: GroupSlot }
export type BotLink = { index: number, saved?: BotState }
export type BotFrame = { snapshot: GroupSnapshot, saved: BotState, lap?: CompletedLap }
export type GroupMessage =
    | { type: 'groupSnapshot', snapshot: GroupSnapshot, bots?: BotFrame[] }
    | { type: 'groupEvent', event: GroupEvent, epoch: number }
export type GroupInput = GroupMessage
    | {
        type: 'groupLink', peer: GroupSlot, connected: boolean, offsetMs: number,
        host: GroupSlot, epoch?: number, bot?: BotLink, release?: string,
    }

export type GroupDisplay = {
    protected?: boolean
    host: GroupSlot
    opponents: {
        slot: GroupSlot
        remote: OpponentPose | null
        ghost: boolean
        contacts: number
        gap: number | null
        ageMs: number | null
    }[]
}
