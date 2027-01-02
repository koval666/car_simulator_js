import type { GroupDisplay, GroupStats } from '../multiplayer/groupTypes'
import type { RelaySample, RoomSession } from '../multiplayer/roomSession'
import type { Display, Interruption } from '../simulation/simulationProtocol'
import type { VehicleSetup } from '../vehicle/setup'
import { eventProperties, relayReports } from './analyticsFormat'

declare const __GAME_VERSION__: string

type Properties = Record<string, string | number>
type Tracker = { track(name?: string, data?: Properties): Promise<unknown> }
type GameEvent = 'game_start' | 'track_load_error' | 'model_load_error' | 'lap_completed'
    | 'room_search' | 'room_entry' | 'room_start' | 'room_shared' | 'room_progress' | 'room_session'
    | 'solo_start' | 'solo_progress' | 'solo_session' | 'simulation_interruption'

function loadTracker() {
    return new Promise<Tracker | undefined>(resolve => {
        const script = document.createElement('script')
        script.async = true
        script.src = 'https://cloud.umami.is/script.js'
        Object.assign(script.dataset, {
            websiteId: 'c1849003-da3e-402e-b4ea-9f31edb69339',
            tag: __GAME_VERSION__,
            autoTrack: 'false',
            saltRotation: 'daily',
            excludeSearch: 'true',
            excludeHash: 'true',
            fetchCredentials: 'omit',
        })
        script.onload = () => resolve((window as Window & { umami?: Tracker }).umami)
        script.onerror = () => resolve(undefined)
        document.head.append(script)
    })
}

const tracker = location.origin === 'https://ya-gonka.teadev.ru' ? loadTracker() : undefined

async function send(name?: string, data?: Properties) {
    if (!tracker) return
    try {
        const client = await tracker
        if (!client) return
        if (name === undefined) await client.track()
        else await client.track(name, data)
        return true
    } catch {}
}

void send()

const relayTotals = new Map<RelaySample['relay'], Record<string, number>>()
let relayReportDue: number | undefined
let relayProblem = false

function observeRelay({ relay, operation, result, ms, missingListings, comparedListings }: RelaySample) {
    relayReportDue ??= Date.now() + 60 * 60_000
    if (result !== 'ok' || (missingListings ?? 0) > 0) relayProblem = true

    let totals = relayTotals.get(relay)
    if (!totals) {
        totals = {}
        relayTotals.set(relay, totals)
    }
    const outcome = operation + '_' + result
    totals[operation] = (totals[operation] ?? 0) + 1
    totals[outcome] = (totals[outcome] ?? 0) + 1
    if (operation === 'search' && result === 'ok') {
        const duration = Math.round(ms)
        totals.searchTotalMs = (totals.searchTotalMs ?? 0) + duration
        totals.searchMaxMs = Math.max(totals.searchMaxMs ?? 0, duration)
    }
    if (comparedListings && missingListings !== undefined) {
        totals.comparisons = (totals.comparisons ?? 0) + 1
        totals.comparedListings = (totals.comparedListings ?? 0) + comparedListings
        totals.missingListings = (totals.missingListings ?? 0) + missingListings
        if (missingListings > 0) totals.mismatches = (totals.mismatches ?? 0) + 1
    }
}

function flushRelayStats() {
    if (relayReportDue === undefined || (!relayProblem && Date.now() < relayReportDue)) return

    for (const report of relayReports(relayTotals)) void send('relay_health', report)
    relayTotals.clear()
    relayReportDue = undefined
    relayProblem = false
}

if (tracker) {
    void import('../multiplayer/roomSession').then(({ setRelayObserver }) => {
        setRelayObserver(observeRelay)
        window.setInterval(flushRelayStats, 5 * 60_000)
    }).catch(() => {})
}

export function recordGameEvent(name: GameEvent, data: Properties) {
    if (tracker) void send(name, eventProperties(name, data))
}

const loadedTracks = new Set<string>()

export async function recordFirstTrackLoad(track: string) {
    if (!tracker || loadedTracks.has(track)) return
    loadedTracks.add(track)
    const key = 'yaGonka.trackLoaded.' + track
    try {
        if (sessionStorage.getItem(key)) return
    } catch {}

    if (await send('track_loaded', { track })) {
        try { sessionStorage.setItem(key, '1') } catch {}
    }
}

let seconds = 0
let frames = 0
const milestones = [60, 300, 900]
let milestone = 0

export function recordDrivingInterval(duration: number, frameCount: number, camera: string) {
    if (!tracker) return
    currentDrive?.interval(duration, frameCount, camera)
    if (milestone === milestones.length) return
    seconds += duration
    frames += frameCount
    if (seconds < milestones[milestone]) return
    const minutes = milestones[milestone++] / 60
    void send('drive_' + minutes + '_min', { fps: Math.round(frames / seconds) })
}

class RoomStats {
    private host: number
    private shared = false
    private peakPlayers: number
    private hostChanges = 0
    private recoveryStart?: number
    private longestRecoveryMs = 0
    private recoveries = 0
    private viaBackup = false
    private pings = 0
    private pingSum = 0
    private maxPingMs = 0

    constructor(private readonly listing: RoomSession['room'],
        private readonly slot: number,
        private readonly ice: RoomSession['ice']) {
        this.host = listing.host
        this.peakPlayers = listing.slots.length
    }

    currentRoster() {
        return {
            role: this.listing.host === this.slot ? 'host' : 'guest',
            players: this.listing.slots.length, activeBots: this.listing.botCount
        }
    }

    observe(players: number, stats: GroupStats) {
        this.peakPlayers = Math.max(this.peakPlayers, players)
        if (this.host !== stats.host) {
            this.host = stats.host
            this.hostChanges++
        }
        if (stats.recovering && this.recoveryStart === undefined) {
            this.recoveryStart = performance.now()
            this.recoveries++
        } else if (!stats.recovering && this.recoveryStart !== undefined) {
            this.longestRecoveryMs = this.maxRecoveryMs()
            this.recoveryStart = undefined
        }
        if (stats.via !== undefined) this.viaBackup = true
        if (players > 1 && stats.rttMs !== null && !stats.recovering) {
            this.pings++
            this.pingSum += stats.rttMs
            this.maxPingMs = Math.max(this.maxPingMs, stats.rttMs)
        }
    }

    private maxRecoveryMs() {
        if (this.recoveryStart === undefined) return this.longestRecoveryMs
        return Math.max(this.longestRecoveryMs, Math.round(performance.now() - this.recoveryStart))
    }

    firstOpponent(group: GroupDisplay, slots: readonly number[]) {
        if (this.shared || !group.opponents.some(peer => peer.remote && slots.includes(peer.slot))) return false
        this.shared = true
        return true
    }

    summary(includeRoles: boolean): Properties {
        const data: Properties = {
            peakPlayers: this.peakPlayers, shared: Number(this.shared),
            hostChanges: this.hostChanges, recoveries: this.recoveries, viaBackup: Number(this.viaBackup),
            endRole: this.host === this.slot ? 'host' : 'guest'
        }
        const ice = this.ice.summary(includeRoles)
        if (ice) data.ice = ice
        if (this.recoveries) {
            data.maxRecoveryMs = this.maxRecoveryMs()
            data.recovering = Number(this.recoveryStart !== undefined)
        }
        if (this.pings) {
            data.avgPingMs = Math.round(this.pingSum / this.pings)
            data.maxPingMs = Math.round(this.maxPingMs)
        }
        return data
    }
}

const started = new Set<string>()

type DriveSettings = {
    track: string, input: string, quality: string, shift: boolean, clutch: boolean, setup: VehicleSetup
}

class DriveStats {
    private readonly start = performance.now()
    private readonly initial: Properties
    private readonly room?: RoomStats
    private readonly views = new Map<string, number>()
    private seconds = 0
    private frames = 0
    private milestone = 0
    private distance = 0
    private previousDistance = 0
    private restarts = 0
    private laps = 0
    private invalidLaps = 0
    private interruptions = 0

    constructor(settings: DriveSettings, admission?: RoomSession, initialDistance = 0) {
        this.previousDistance = -initialDistance
        const { track, input, quality, shift, clutch, setup } = settings
        const key = (admission ? 'room:' : 'solo:') + track
        this.initial = { track, input, quality, repeat: Number(started.has(key)) }
        started.add(key)
        if (admission) {
            const { room, options } = admission
            this.room = new RoomStats(room, options.slot, admission.ice)
            this.initial.role = room.host === options.slot ? 'host' : 'guest'
            this.initial.players = room.slots.length
            this.initial.bots = Number(!!room.botRoster)
        }
        recordGameEvent(this.room ? 'room_start' : 'solo_start', {
            ...this.initial, shift: shift ? 'auto' : 'manual', clutch: clutch ? 'auto' : 'manual',
            abs: Number(setup.abs), tc: Number(setup.tc), differential: setup.differential
        })
    }

    recordInterruption(event: Interruption) {
        this.interruptions++
        const data: Properties = {
            ...this.initial, ...this.room?.currentRoster(),
            mode: this.room ? 'room' : 'solo', cause: event.cause,
            lagMs: Math.round(event.lagMs), inputAgeMs: Math.round(event.inputAgeMs),
            stepCount: event.stepCount, seconds: this.elapsed(), interruptions: this.interruptions
        }
        if (event.avgStepMs !== undefined) data.avgStepMs = Math.round(event.avgStepMs * 1000) / 1000
        recordGameEvent('simulation_interruption', data)
    }

    observeRoom(slots: readonly number[], stats: GroupStats, group: GroupDisplay) {
        if (!this.room) return
        const players = slots.length
        this.room.observe(players, stats)
        if (this.room.firstOpponent(group, slots)) {
            recordGameEvent('room_shared', { ...this.initial, players, seconds: this.elapsed() })
        }
    }

    restart() {
        this.previousDistance += this.distance
        this.distance = 0
        this.restarts++
    }

    accept(data: Display) {
        this.distance = data.distance
        if (!data.results) return
        for (const result of data.results) {
            if (result.invalid) this.invalidLaps++
            else this.laps++
        }
    }

    interval(duration: number, frameCount: number, camera: string) {
        this.seconds += duration
        this.frames += frameCount
        this.views.set(camera, (this.views.get(camera) ?? 0) + duration)
        if (this.milestone < milestones.length && this.seconds >= milestones[this.milestone]) {
            recordGameEvent(this.room ? 'room_progress' : 'solo_progress', {
                ...this.summary(), minutes: milestones[this.milestone++] / 60
            })
        }
    }

    private elapsed() { return Math.round((performance.now() - this.start) / 1000) }

    private summary(includeRoles = false) {
        const data: Properties = {
            ...this.initial, ...this.room?.summary(includeRoles), seconds: this.elapsed(), activeSeconds: Math.round(this.seconds),
            meters: Math.round(this.previousDistance + this.distance), restarts: this.restarts,
            laps: this.laps, invalidLaps: this.invalidLaps, interruptions: this.interruptions
        }
        if (this.seconds) {
            data.fps = Math.round(this.frames / this.seconds)
            data.camera = [...this.views].sort((a, b) => b[1] - a[1])[0][0]
        }
        return data
    }

    finish(reason: string) {
        recordGameEvent(this.room ? 'room_session' : 'solo_session', { ...this.summary(true), reason })
    }
}

export let currentDrive: DriveStats | undefined

export function startDriveStats(settings: DriveSettings, room?: RoomSession, initialDistance = 0) {
    if (!tracker) return
    endDriveStats('replace')
    currentDrive = new DriveStats(settings, room, initialDistance)
}

export function endDriveStats(reason: 'leave' | 'pagehide' | 'worker_error' | 'replace' | 'replay' | 'trial') {
    currentDrive?.finish(reason)
    currentDrive = undefined
    if (reason === 'leave' || reason === 'pagehide' || reason === 'worker_error') flushRelayStats()
}

if (tracker) window.addEventListener('pagehide', () => endDriveStats('pagehide'))
