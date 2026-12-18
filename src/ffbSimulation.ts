import { MemoryEffect, virtualEncoding } from './ffbReports'

const forceHz = 100

export const simulationLimits = Object.freeze({
    maxNm: 1,
    slewNmPerSecond: 10,
    unitsPerNm: 1000,
    forceHz,
    periodMs: 1000 / forceHz,
    timeoutMs: 50,
})

type State = 'Выключено' | 'Проверка' | 'Готово' | 'Включено' | 'Заблокировано'
type Sample = { session: number, step: number | null, atMs: number, rawNm: number }
type Command = Sample & { sentMs: number, limitedNm: number, logical: number }
type ConfirmedCommand = Command & {
    acknowledgedMs: number
    startMs?: number
    expiresMs?: number
    startAcknowledgedMs?: number
}
type Session = {
    id: number
    unlock?: () => void
    timer?: number
    lastTickMs?: number
    effect?: MemoryEffect
    latest?: Sample
    previous?: ConfirmedCommand
    pending?: Command
}

const { maxNm, slewNmPerSecond, unitsPerNm, periodMs, timeoutMs } = simulationLimits

function limit(sample: Sample, now: number, previous?: Command): Command {
    const elapsed = previous ? now - previous.sentMs : 0
    if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed > timeoutMs) {
        throw new Error('Скачок интервала отправки')
    }

    const last = previous?.logical ?? 0
    const maxStep = Math.floor(slewNmPerSecond * unitsPerNm * elapsed / 1000)
    const target = Math.max(-maxNm, Math.min(maxNm, sample.rawNm))
    const limited = Math.max(last - maxStep, Math.min(last + maxStep, target * unitsPerNm))
    const logical = Math.trunc(limited)
    const limitedNm = limited / unitsPerNm
    return { ...sample, sentMs: now, limitedNm, logical }
}

export class FfbSimulation {
    private readonly restriction: () => string | undefined
    private serial = 0
    private session?: Session
    private effect?: MemoryEffect
    private commands: ConfirmedCommand[] = []
    private transitions: { session: number, atMs: number, state: State, reason: string }[] = []
    private constrainedMs = 0
    private elapsedMs = 0
    private skipped = 0
    private errors = 0
    private sent = 0
    private starts = 0
    private totalAgeMs = 0
    private maxAgeMs = 0
    state: State = 'Выключено'
    reason = ''

    constructor(restriction: () => string | undefined) {
        this.restriction = restriction
    }

    get command() {
        return this.session?.previous
    }

    get limitedNm() {
        return (this.session?.pending ?? this.command)?.limitedNm
    }

    private transition(state: State, reason = '') {
        this.state = state
        this.reason = reason
        this.transitions.push({ session: this.serial, atMs: performance.now(), state, reason })
        if (this.transitions.length > 100) this.transitions.shift()
    }

    async prepare() {
        if (this.session) return

        const session: Session = { id: ++this.serial }
        this.session = session
        this.transition('Проверка')
        const reason = this.restriction()
        if (reason) return this.block(reason)
        if (!navigator.locks) return this.block('Для блокировки других вкладок нужен Web Locks на HTTPS или localhost')

        try {
            await navigator.locks.request('car-simulator-ffb', { ifAvailable: true }, async lock => {
                if (session !== this.session) return
                if (!lock) return this.block('Завершите имитацию в другой вкладке')

                const reason = this.restriction()
                if (reason) return this.block(reason)
                this.transition('Готово')
                await new Promise<void>(resolve => { session.unlock = resolve })
            })
        } catch {
            if (session === this.session) this.block('Не удалось занять блокировку вкладки')
        }
    }

    tryStart(): boolean {
        const session = this.session
        if (!session || this.state !== 'Готово') return false

        const reason = this.restriction()
        if (reason) {
            this.block(reason)
            return false
        }

        try {
            this.effect = session.effect = new MemoryEffect()
        } catch (error) {
            this.fail(error)
            return false
        }

        this.commands = []
        this.skipped = this.errors = this.sent = this.starts = 0
        this.constrainedMs = this.elapsedMs = this.totalAgeMs = this.maxAgeMs = 0
        this.transition('Включено')
        session.latest = { session: session.id, step: null, atMs: performance.now(), rawNm: 0 }
        void this.tick(session)
        return session === this.session
    }

    sample(rawNm: number, atMs: number, step: number) {
        const session = this.session
        if (!session || this.state !== 'Включено') return
        if (!Number.isFinite(rawNm) || !Number.isFinite(atMs)) {
            this.fail(new Error('Некорректный образец момента'))
            return
        }

        const last = session.latest ?? session.pending ?? session.previous
        if ((last && atMs < last.atMs) || atMs > performance.now()) {
            return this.fail(new Error('Нарушен порядок образцов'))
        }
        if (last && atMs - last.atMs > timeoutMs) return this.fail(new Error('Нет свежего образца'))

        session.latest = { session: session.id, step, atMs, rawNm }
    }

    private async tick(session: Session) {
        if (session !== this.session || !session.effect) return
        const reason = this.restriction()
        if (reason) return this.stop(reason)

        const now = performance.now()
        if (session.lastTickMs !== undefined) {
            this.skipped += Math.max(0, Math.floor((now - session.lastTickMs) / periodMs) - 1)
        }
        session.lastTickMs = now
        const last = session.pending ?? session.previous
        if (last && now - last.sentMs > timeoutMs) {
            return this.fail(new Error(session.pending ? 'Нет ответа' : 'Нет свежей команды'))
        }

        const sample = session.latest
        const newest = sample ?? last
        if (newest && now >= newest.atMs + timeoutMs) {
            this.skipped++
            return this.fail(new Error('Устаревший образец'))
        }

        session.timer = window.setTimeout(() => void this.tick(session), periodMs)
        if (session.pending || !sample || sample.session !== session.id) {
            this.skipped++
            return
        }

        session.latest = undefined
        try {
            const command = limit(sample, now, session.previous)
            session.pending = command
            const validUntilMs = command.atMs + timeoutMs
            const renewByMs = session.effect.state(now).expiresMs
            await session.effect.setMagnitude(command.logical, validUntilMs)
            const acknowledgedMs = performance.now()
            if (!this.acceptResponse(session, validUntilMs, acknowledgedMs)) return

            const confirmed: ConfirmedCommand = { ...command, acknowledgedMs }
            this.recordCommand(session, confirmed)
            const playback = await session.effect.start(validUntilMs, renewByMs)
            const startAcknowledgedMs = performance.now()
            if (!this.acceptResponse(session, validUntilMs, startAcknowledgedMs)) return

            confirmed.startMs = playback.startMs
            confirmed.expiresMs = playback.expiresMs
            confirmed.startAcknowledgedMs = startAcknowledgedMs
            this.starts++
            session.pending = undefined
        } catch (error) {
            if (session === this.session) this.fail(error)
        }
    }

    private acceptResponse(session: Session, validUntilMs: number, now: number) {
        if (session !== this.session) return false

        const reason = this.restriction()
        if (reason) {
            this.stop(reason)
            return false
        }
        if (now >= validUntilMs) {
            this.fail(new Error('Поздний ответ'))
            return false
        }
        return true
    }

    private recordCommand(session: Session, command: ConfirmedCommand) {
        const previous = session.previous
        session.previous = command
        this.sent++
        this.commands.push(command)
        if (this.commands.length > 1000) this.commands.shift()

        const age = command.sentMs - command.atMs
        this.totalAgeMs += age
        this.maxAgeMs = Math.max(this.maxAgeMs, age)
        if (previous) {
            const elapsed = command.sentMs - previous.sentMs
            this.elapsedMs += elapsed
            if (Math.abs(previous.rawNm - previous.limitedNm) > 1e-9) this.constrainedMs += elapsed
        }
    }

    private fail(error: unknown) {
        this.errors++
        this.block(error instanceof Error ? error.message : 'Ошибка имитации')
    }

    private block(reason: string) {
        this.stop(reason, 'Заблокировано')
    }

    stop(reason: string, state: 'Выключено' | 'Заблокировано' = 'Выключено') {
        const session = this.session
        if (!session) return

        this.session = undefined
        this.transition(state, reason)
        clearTimeout(session.timer)
        session.effect?.release()
        session.unlock?.()
    }

    metrics() {
        const now = performance.now()
        const wheel = this.effect?.state(now)
        const intervals = this.commands.slice(1).map((command, i) => command.sentMs - this.commands[i].sentMs)
        intervals.sort((a,b) => a-b)
        const percentile = (p: number) => intervals[Math.ceil(p*intervals.length)-1] ?? null
        const last = this.commands.at(-1)
        const cutoffMs = now - 1000
        const sendHz = this.commands.filter(command => command.sentMs > cutoffMs).length
        const mid = Math.floor(intervals.length / 2)
        const medianMs = intervals.length && intervals.length % 2 === 0
            ? (intervals[mid-1] + intervals[mid]) / 2 : percentile(.5)
        return {
            sendHz, sent: this.sent, skipped: this.skipped, errors: this.errors,
            limitedPercent: this.elapsedMs ? 100 * this.constrainedMs / this.elapsedMs : null,
            ageMs: last ? last.sentMs - last.atMs : null,
            meanAgeMs: this.sent ? this.totalAgeMs / this.sent : null,
            maxAgeMs: this.sent ? this.maxAgeMs : null,
            starts: this.starts, expirations: wheel?.expirations ?? 0,
            gaps: wheel?.gaps ?? 0, gapMs: wheel?.gapMs ?? 0, maxGapMs: wheel?.maxGapMs ?? 0,
            playing: wheel?.playing ?? false, lastExpiredMs: wheel?.lastExpiredMs ?? null,
            outputNm: wheel ? wheel.output / unitsPerNm : null,
            wheel: wheel ?? null,
            medianMs, p95Ms: percentile(.95), p99Ms: percentile(.99), maxMs: percentile(1),
        }
    }

    snapshot() {
        const { wheel, ...metrics } = this.metrics()
        return {
            mode: 'memory', hardwareWrites: 0, measuredNm: null, limits: simulationLimits,
            encoding: virtualEncoding, effectMode: 'timed', restart: 'each-fresh-command', wheel,
            transitions: [...this.transitions], metrics, commands: this.commands.map(command => ({ ...command })),
            reports: this.effect?.snapshot() ?? [],
        }
    }
}
