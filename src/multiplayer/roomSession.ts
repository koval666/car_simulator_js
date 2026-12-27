import type { DriverProfile } from '../profile'
import type { LapEvent } from '../timing/lapTimer'
import type { TrackDayView } from './trackDay'
import { canStartRooms } from './availability'
import type { GroupInput, GroupMessage, GroupOptions, GroupSlot, GroupStats } from './groupTypes'
import type { PairTrack } from './types'

export type RoomSettings = { name: string, track: PairTrack, limit: number, botRoster?: number[] }
export type RoomListing = RoomSettings & { id: string, slots: GroupSlot[], host: GroupSlot, expires: number, botCount: number }

export type RoomPerformance = { load: number, lagMs: number, stops: 0 | 1 }
export type HostReleased = { type: 'hostReleased', release: string }

export type RoomSession = {
    readonly options: GroupOptions & { pit: number }
    readonly room: RoomListing & { readonly joinHint: string }
    readonly trackDay: {
        begin(generation: number): void
        record(generation: number, event: LapEvent): void
        view(): TrackDayView
    }
    bind(receive: (input: GroupInput | { type: 'lapInterrupted' }) => void, status: (text: string) => void): void
    attach(): void
    send(message: GroupMessage | HostReleased): void
    adjustBots(delta: -1 | 1): void
    clearCurrentPerformance(): void
    reportPerformance(sample: RoomPerformance): void
    setDriverProfile(profile: DriverProfile): void
    opponentProfile(slot: GroupSlot): DriverProfile | undefined
    stats(): GroupStats
    close(): Promise<void>
}

type Transport = {
    listRooms(): Promise<RoomListing[]>
    openRoom(settings: RoomSettings & { pitCount?: number }, signal: AbortSignal, listing?: RoomListing): Promise<RoomSession>
}

async function transport() {
    if (!import.meta.env.DEV || !canStartRooms()) throw new Error('Каталог недоступен на этом стенде')
    const modules = import.meta.glob<Transport>('/tools/multiplayer/grRoom.js')
    return modules['/tools/multiplayer/grRoom.js']()
}

export async function listRooms() {
    return (await transport()).listRooms()
}

export async function createRoom(settings: RoomSettings, signal: AbortSignal, pitCount?: number) {
    return (await transport()).openRoom({ ...settings, pitCount }, signal)
}

export async function joinRoom(room: RoomListing, signal: AbortSignal, pitCount?: number) {
    return (await transport()).openRoom({ ...room, pitCount }, signal, room)
}
