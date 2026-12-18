export const virtualEffectDurationMs = 20

type PlaybackMode = 'timed' | 'hold'

export function assertVirtualMagnitude(value: number) {
    if (!Number.isInteger(value) || Math.abs(value) > 10000) throw new RangeError('Команда за пределами HID')
}

export class VirtualWheel {
    private readonly mode: PlaybackMode
    private timeMs = 0
    private connected = true
    private magnitude = 0
    private playing = false
    private expiresMs: number | null = null
    private lastExpiredMs: number | null = null
    private expirations = 0
    private gapStartMs: number | null = null
    private gaps = 0
    private gapMs = 0
    private maxGapMs = 0

    constructor(mode: PlaybackMode = 'timed') {
        this.mode = mode
    }

    setMagnitude(timeMs: number, value: number) {
        assertVirtualMagnitude(value)
        this.acceptAt(timeMs)
        this.magnitude = value
    }

    start(timeMs: number, durationMs = virtualEffectDurationMs) {
        if (!Number.isFinite(durationMs) || durationMs <= 0) throw new RangeError('Некорректный срок эффекта')
        this.acceptAt(timeMs)
        if (this.gapStartMs !== null && timeMs > this.gapStartMs) {
            const gap = timeMs - this.gapStartMs
            this.gaps++
            this.gapMs += gap
            this.maxGapMs = Math.max(this.maxGapMs, gap)
        }
        this.gapStartMs = null
        this.playing = true
        this.expiresMs = this.mode === 'timed' ? timeMs + durationMs : null
    }

    stop(timeMs: number) {
        this.acceptAt(timeMs)
        this.gapStartMs = null
        this.endPlayback()
    }

    disconnect(timeMs: number) {
        this.advanceTo(timeMs)
        this.connected = false
        this.gapStartMs = null
        this.endPlayback()
        this.magnitude = 0
    }

    reconnect(timeMs: number) {
        this.advanceTo(timeMs)
        this.connected = true
    }

    snapshot(timeMs: number) {
        this.advanceTo(timeMs)
        return {
            connected: this.connected,
            magnitude: this.magnitude,
            output: this.playing ? this.magnitude : 0,
            playing: this.playing,
            expiresMs: this.expiresMs,
            lastExpiredMs: this.lastExpiredMs,
            expirations: this.expirations,
            gaps: this.gaps,
            gapMs: this.gapMs,
            maxGapMs: this.maxGapMs,
        }
    }

    private acceptAt(timeMs: number) {
        if (!this.connected) throw new Error('Виртуальная база отключена')
        this.advanceTo(timeMs)
    }

    private advanceTo(timeMs: number) {
        if (!Number.isFinite(timeMs) || timeMs < this.timeMs) throw new RangeError('Нарушен ход времени базы')
        this.timeMs = timeMs
        if (this.expiresMs !== null && timeMs >= this.expiresMs) {
            this.lastExpiredMs = this.expiresMs
            this.gapStartMs = this.expiresMs
            this.expirations++
            this.endPlayback()
        }
    }

    private endPlayback() {
        this.playing = false
        this.expiresMs = null
    }
}
