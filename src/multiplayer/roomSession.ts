import type { DriverProfile } from '../profile'
import type { LapEvent } from '../timing/lapTimer'
import type { TrackDayView } from './trackDay'
import { canStartRooms } from './availability'
import { IceMetrics } from './iceMetrics'
import type { GroupInput, GroupMessage, GroupOptions, GroupSlot, GroupStats } from './groupTypes'
import type { PairTrack } from './types'

export type RoomSettings = { name: string, track: PairTrack, vehicleId: string, limit: number, botRoster?: number[] }
export type RoomListing = RoomSettings & { id: string, slots: GroupSlot[], host: GroupSlot, expires: number, botCount: number }

export type RoomPerformance = { load: number, lagMs: number, stops: 0 | 1 }
export type HostReleased = { type: 'hostReleased', release: string }

export type RoomSession = {
    readonly ice: IceMetrics
    readonly options: GroupOptions & { pit: number }
    readonly room: RoomListing & { readonly joinHint: string, readonly generation: number }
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
    monitorInactivity(monitor: { setAlone(alone: boolean): void, check(): boolean }): void
    tryCloseIfAlone(): Promise<void> | undefined
    close(): Promise<void>
}

export type RelaySample = {
    relay: 'primal' | 'nostr'
    operation: 'search' | 'subscribe' | 'publish' | 'refresh' | 'signal'
    result: 'ok' | 'blocked' | 'restricted' | 'rate-limited' | 'timeout' | 'error'
    ms: number
    comparedListings?: number
    missingListings?: number
}

type RelayObserver = (sample: RelaySample) => void
let relayObserver: RelayObserver | undefined

export function setRelayObserver(observer: RelayObserver) {
    if (import.meta.env.PROD) relayObserver = observer
}

type Transport = {
    listRooms(observer?: RelayObserver): Promise<RoomListing[]>
    openRoom(settings: RoomSettings & { pitCount?: number },
        signal: AbortSignal,
        listing?: RoomListing,
        observer?: RelayObserver,
        ice?: IceMetrics): Promise<RoomSession>
}

async function transport() {
    if (!canStartRooms()) throw new Error('Каталог комнат недоступен')
    const modules = import.meta.glob<Transport>('/tools/multiplayer/grRoom.js')
    return modules['/tools/multiplayer/grRoom.js']()
}

export async function listRooms() {
    return (await transport()).listRooms(relayObserver)
}

export async function createRoom(settings: RoomSettings, signal: AbortSignal, pitCount?: number) {
    return (await transport()).openRoom({ ...settings, pitCount }, signal, undefined, relayObserver)
}

export async function joinRoom(room: RoomListing,
    signal: AbortSignal,
    pitCount?: number,
    attempts: Record<string, number> = {}) {

    const ice = new IceMetrics()
    let success = false
    try {
        const session = await (await transport()).openRoom({ ...room, pitCount }, signal, room, relayObserver, ice)
        success = true
        return session
    } finally {
        ice.finishEntry(attempts, success, signal.aborted)
    }
}

function availableRooms(rooms: RoomListing[], { track, vehicleId }: RoomSettings, skipped: Set<string>) {
    const now = Date.now()
    return rooms.filter(room => room.track === track && room.vehicleId === vehicleId && !room.botRoster
        && room.expires * 1000 > now && room.slots.length < room.limit && !skipped.has(room.id))
        .sort((a, b) => b.slots.length - a.slots.length || a.id.localeCompare(b.id))
}

export async function findOrCreateRoom(settings: RoomSettings,
    signal: AbortSignal,
    pitCount: number | undefined,
    showAttempt: (action: 'join' | 'create', name: string) => void,
    attempts?: Record<string, number>) {

    const skipped = new Set<string>()
    async function tryJoin(rooms: RoomListing[]) {
        for (const room of rooms) {
            signal.throwIfAborted()
            if (room.expires * 1000 <= Date.now()) continue
            showAttempt('join', room.name)
            try {
                return await joinRoom(room, signal, pitCount, attempts)
            } catch {
                signal.throwIfAborted()
                skipped.add(room.id)
            }
        }
    }

    signal.throwIfAborted()
    const rooms = await listRooms()
    const joined = await tryJoin(availableRooms(rooms, settings, skipped))
    if (joined) return joined

    signal.throwIfAborted()
    showAttempt('create', settings.name)
    const created = await createRoom(settings, signal, pitCount)
    skipped.add(created.room.id)
    const cancel = () => void created.close()
    signal.addEventListener('abort', cancel, { once: true })
    try {
        // Даём реле время показать объявления, опубликованные одновременно с нашим.
        await new Promise(resolve => setTimeout(resolve, 500))
        signal.throwIfAborted()
        const current = await listRooms().catch(() => [])
        signal.throwIfAborted()
        const preferred = availableRooms(current, settings, skipped)
            .filter(room => room.slots.length > 1 || room.id < created.room.id)
        if (!preferred.length) return created

        const closing = created.tryCloseIfAlone()
        if (!closing) return created
        await closing
        const winner = await tryJoin(preferred)
        if (winner) return winner

        signal.throwIfAborted()
        showAttempt('create', settings.name)
        return createRoom(settings, signal, pitCount)
    } finally {
        signal.removeEventListener('abort', cancel)
    }
}
