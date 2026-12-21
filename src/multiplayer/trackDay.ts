import { isPaintId, validNickname, type DriverProfile } from '../profile'
import type { LapEvent } from '../timing/lapTimer'
import { slots, type GroupSlot } from './groupTypes'

export type TrackDayEntry = DriverProfile & {
    id: string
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

type Receipt = { lap: number, time: number | null, reason: string }

type Standing = Omit<TrackDayEntry, 'mine'> & {
    generation: number
    lap: number
    crossings: number[]
    invalid: string
    last: Receipt | null
}

function counter(value: number) {
    return Number.isSafeInteger(value) && value > 0
}

function duration(value: number | null) {
    return value === null || Number.isFinite(value) && value > 0
}

function validReason(value: string) {
    return typeof value === 'string' && value.length <= 80
}

function validStanding(row: Standing) {
    return !!row && typeof row.id === 'string' && /^[a-f0-9]{64}$/.test(row.id)
        && validNickname(row.nickname) && isPaintId(row.color)
        && (row.slot === null || slots.includes(row.slot)) && duration(row.best)
        && counter(row.generation) && (row.lap === 0 || counter(row.lap))
        && validReason(row.invalid) && Array.isArray(row.crossings) && row.crossings.length <= 4
        && row.crossings.every((time, i) => Number.isFinite(time) && time >= 0 && (!i || time > row.crossings[i - 1]))
        && (row.last === null || row.last && counter(row.last.lap)
            && duration(row.last.time) && validReason(row.last.reason))
}

function finish(row: Standing): Receipt {
    const { lap, crossings } = row
    const reason = row.invalid || (crossings.length === 4 ? '' : 'Нарушен порядок секторов')
    const time = reason ? null : crossings[3] - crossings[0]
    if (time !== null && (row.best === null || time < row.best)) row.best = time
    return { lap, time, reason }
}

export class TrackDayTable {
    private readonly rows = new Map<string, Standing>()
    private readonly active = new Map<GroupSlot, Standing>()
    private entries?: TrackDayEntry[]

    standings(mine: string) {
        return this.entries ??= Array.from(this.rows.values(), ({ id, nickname, color, slot, best }) =>
            ({ id, nickname, color, slot, best, mine: mine === id }))
            .sort((a, b) => (a.best ?? Infinity) - (b.best ?? Infinity) || a.id.localeCompare(b.id))
    }

    page(offset: number) {
        const rows = Array.from(this.rows.values())
        return { rows: rows.slice(offset, offset + 5), next: offset + 5 < rows.length ? offset + 5 : null }
    }

    restore(row: Standing) {
        if (!validStanding(row)) return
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

    register(slot: GroupSlot, id: string, generation: number, profile: DriverProfile) {
        if (!counter(generation) || this.occupied(id, slot)) return
        const active = this.active.get(slot)
        if (active && (active.id !== id || active.generation > generation)) return
        if (active?.generation === generation) return active

        const row: Standing = {
            id, slot, generation, nickname: profile.nickname, color: profile.color,
            best: this.rows.get(id)?.best ?? null, lap: 0, crossings: [], invalid: '', last: null,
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

    depart(slot: GroupSlot) {
        const row = this.active.get(slot)
        if (!row) return
        const retired = { ...row, slot: null, lap: 0, crossings: [], invalid: '', last: null }
        this.restore(retired)
        return retired
    }

    record(slot: GroupSlot, generation: number, event: LapEvent) {
        const row = this.active.get(slot)
        if (!row || row.generation !== generation || !event || !counter(event.lap)) return
        if ('gate' in event && event.gate === 3 && row.last?.lap === event.lap) {
            return { receipt: row.last }
        }
        if (event.lap < row.lap || row.last?.lap === event.lap) return
        if ('invalid' in event) {
            if (event.lap !== row.lap || !validReason(event.invalid) || !event.invalid) return
            row.invalid ||= event.invalid
            return { changed: row }
        }

        const { gate, time, lap } = event
        if (!Number.isInteger(gate) || gate < 0 || gate > 3 || !Number.isFinite(time) || time < 0) return
        if (lap > row.lap) {
            row.lap = lap
            row.crossings = []
            row.invalid = gate === 0 ? '' : 'Нет старта круга'
        }

        if (row.crossings[gate] === time) return
        if (gate !== row.crossings.length || time <= (row.crossings.at(-1) ?? -1)) {
            row.invalid ||= 'Нарушен порядок секторов'
        } else {
            row.crossings.push(time)
        }
        if (gate !== 3) return { changed: row }

        const previous = row.best
        row.last = finish(row)
        if (row.best !== previous) this.entries = undefined
        return { changed: row, receipt: row.last }
    }
}
