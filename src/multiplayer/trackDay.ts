import { isPaintId, validNickname, type DriverProfile } from '../profile'
import type { CompletedLap } from '../timing/lapTimer'
import { vehicles } from '../vehicle/catalog'
import { allowsVehicle } from '../world/tracks/access'
import { slots, type GroupSlot } from './groupTypes'

export type TrackDayEntry = DriverProfile & {
    id: string
    vehicleId: string
    slot: GroupSlot | null
    mine: boolean
    best: number | null
}

export type TrackDayView = {
    elapsedMs: number
    entries: readonly TrackDayEntry[]
    status: 'ready' | 'pending' | 'confirmed' | 'invalid' | 'disconnected'
    lap: number
    reason: string
    lastTime: number | null
}

type Standing = Omit<TrackDayEntry, 'mine'> & {
    generation: number
    last: CompletedLap | null
}

function counter(value: number) {
    return Number.isSafeInteger(value) && value > 0
}

function duration(value: number) {
    return Number.isFinite(value) && value > 0
}

export class TrackDayTable {
    private readonly rows = new Map<string, Standing>()
    private readonly active = new Map<GroupSlot, Standing>()
    private entries?: TrackDayEntry[]

    constructor(private readonly track: string) {}

    validVehicle(vehicleId: string) {
        return vehicles.some(vehicle => vehicle.id === vehicleId) && allowsVehicle(this.track, vehicleId)
    }

    validStanding(row: Standing) {
        return !!row && typeof row.id === 'string' && /^[a-f0-9]{64}$/.test(row.id)
            && this.validVehicle(row.vehicleId)
            && validNickname(row.nickname) && isPaintId(row.color)
            && (row.slot === null || slots.includes(row.slot)) && (row.best === null || duration(row.best))
            && counter(row.generation)
            && (row.last === null || !!row.last && counter(row.last.lap) && duration(row.last.time)
                && row.best !== null && row.best <= row.last.time)
    }

    standings(mine: string) {
        return this.entries ??= Array.from(this.rows.values(), ({ id, vehicleId, nickname, color, slot, best }) =>
            ({ id, vehicleId, nickname, color, slot, best, mine: mine === id }))
            .sort((a, b) => (a.best ?? Infinity) - (b.best ?? Infinity) || a.id.localeCompare(b.id))
    }

    page(offset: number) {
        const rows = Array.from(this.rows.values())
        return { rows: rows.slice(offset, offset + 5), next: offset + 5 < rows.length ? offset + 5 : null }
    }

    restore(row: Standing) {
        if (!this.validStanding(row)) return
        const previous = this.rows.get(row.id)
        if (previous?.slot != null) this.active.delete(previous.slot)
        if (row.slot !== null) {
            const old = this.active.get(row.slot)
            if (old && old.id !== row.id) this.depart(row.slot)
            this.active.set(row.slot, row)
        }
        if (row.slot === null && row.best === null) this.rows.delete(row.id)
        else this.rows.set(row.id, row)
        this.entries = undefined
    }

    occupied(id: string, slot: GroupSlot) {
        const row = this.rows.get(id)
        return row?.slot != null && row.slot !== slot
    }

    register(slot: GroupSlot,
        id: string,
        generation: number,
        profile: DriverProfile,
        vehicleId: string) {
        if (!this.validVehicle(vehicleId) || !counter(generation) || this.occupied(id, slot)) return
        const active = this.active.get(slot)
        if (active && (active.id !== id || active.generation > generation)) return
        if (active?.generation === generation) return active

        const row: Standing = {
            id, vehicleId, slot, generation, nickname: profile.nickname, color: profile.color,
            best: this.rows.get(id)?.best ?? null, last: null,
        }
        this.restore(row)
        return row
    }

    updateProfile(slot: GroupSlot, profile: DriverProfile) {
        const row = this.active.get(slot)
        if (!row || row.nickname === profile.nickname && row.color === profile.color) return
        row.nickname = profile.nickname
        row.color = profile.color
        this.entries = undefined
        return row
    }

    remove(id: string) {
        const row = this.rows.get(id)
        if (!row) return
        if (row.slot !== null) this.active.delete(row.slot)
        this.rows.delete(id)
        this.entries = undefined
    }

    depart(slot: GroupSlot) {
        const row = this.active.get(slot)
        if (!row) return
        const retired = { ...row, slot: null, last: null }
        this.restore(retired)
        return retired
    }

    evaluate(slot: GroupSlot, generation: number, result: CompletedLap) {
        const row = this.active.get(slot)
        if (!row || row.generation !== generation || !result) return

        const { lap, time } = result
        if (!counter(lap) || !duration(time)) return
        if (row.last && lap < row.last.lap) return
        if (row.last?.lap === lap) return { receipt: row.last }

        const receipt = { lap, time }
        const best = Math.min(row.best ?? Infinity, time)
        return { changed: { ...row, best, last: receipt }, receipt }
    }
}
