import { MemoryEffect } from './ffbReports'

export const simulationLimits = Object.freeze({
    maxNm: 1,
    slewNmPerSecond: 10,
    unitsPerNm: 1000,
    periodMs: 10,
    timeoutMs: 50,
})

type State = 'Выключено' | 'Проверка' | 'Готово' | 'Включено' | 'Заблокировано'
type Sample = { session: number, atMs: number, rawNm: number }
type Command = Sample & { sentMs: number, limitedNm: number, logical: number }
type Session = {
    id: number
    unlock?: () => void
    timer?: number
    lastTickMs?: number
    effect?: MemoryEffect
    latest?: Sample
    previous?: Command
    pending?: Command
}

const { maxNm, slewNmPerSecond, unitsPerNm, periodMs, timeoutMs } = simulationLimits

function limit(sample: Sample, now: number, previous?: Command): Command {
    const elapsed = previous ? now - previous.sentMs : 0
    if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed > timeoutMs) {
        throw new Error('Скачок интервала отправки')
    }

    const last = previous?.logical ?? 0
    const maxStep = Math.floor(slewNmPerSecond * unitsPerNm * Math.min(elapsed, periodMs) / 1000)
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
    private commands: Command[] = []
    private transitions: { session: number, atMs: number, state: State, reason: string }[] = []
    private constrainedMs = 0
    private elapsedMs = 0
    private skipped = 0
    private errors = 0
    private sent = 0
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

    start() {
        const session = this.session
        if (!session || this.state !== 'Готово') return

        const reason = this.restriction()
        if (reason) return this.block(reason)
        try {
            this.effect = session.effect = new MemoryEffect()
            this.commands = []
            this.skipped = this.errors = this.sent = this.constrainedMs = this.elapsedMs = 0
            this.transition('Включено')
            session.latest = { session: session.id, atMs: performance.now(), rawNm: 0 }
            this.tick(session)
        } catch (error) {
            this.fail(error)
        }
    }

    sample(rawNm: number, atMs: number) {
        const session = this.session
        if (!session || this.state !== 'Включено') return
        if (!Number.isFinite(rawNm) || !Number.isFinite(atMs)) {
            this.fail(new Error('Некорректный образец момента'))
            return
        }

        session.latest = { session: session.id, atMs, rawNm }
    }

    private tick(session: Session) {
        if (session !== this.session || !session.effect) return
        const reason = this.restriction()
        if (reason) return this.stop(reason)

        const now = performance.now()
        const previous = session.previous
        const sample = session.latest
        if (session.lastTickMs !== undefined) {
            this.skipped += Math.max(0, Math.floor((now-session.lastTickMs)/periodMs)-1)
        }
        session.lastTickMs = now
        const last = session.pending ?? previous
        if (last && now - last.sentMs > timeoutMs) {
            return this.fail(new Error(session.pending ? 'Нет ответа' : 'Нет свежей команды'))
        }
        session.timer = window.setTimeout(() => this.tick(session), periodMs)
        if (session.pending || !sample || sample.session !== session.id) {
            this.skipped++
            return
        }

        session.latest = undefined
        if (now < sample.atMs || now - sample.atMs > timeoutMs) {
            this.skipped++
            return this.fail(new Error('Устаревший образец'))
        }

        try {
            const command = limit(sample, now, previous)
            session.pending = command
            session.effect.play(command.logical).then(() => {
                if (session !== this.session) return
                if (performance.now() - now > timeoutMs) return this.fail(new Error('Поздний ответ'))

                session.pending = undefined
                session.previous = command
                this.sent++
                this.commands.push(command)
                if (this.commands.length > 1000) this.commands.shift()
                if (previous) {
                    this.elapsedMs += now - previous.sentMs
                    if (Math.abs(previous.rawNm-previous.limitedNm) > 1e-9) this.constrainedMs += now - previous.sentMs
                }
            }, error => {
                if (session === this.session) this.fail(error)
            })
        } catch (error) {
            this.fail(error)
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
        const intervals = this.commands.slice(1).map((command, i) => command.sentMs - this.commands[i].sentMs)
        intervals.sort((a,b) => a-b)
        const percentile = (p: number) => intervals[Math.ceil(p*intervals.length)-1] ?? null
        const last = this.commands.at(-1)
        const cutoffMs = performance.now() - 1000
        const sendHz = this.commands.filter(command => command.sentMs > cutoffMs).length
        const mid = Math.floor(intervals.length / 2)
        const medianMs = intervals.length && intervals.length % 2 === 0
            ? (intervals[mid-1] + intervals[mid]) / 2 : percentile(.5)
        return {
            sendHz, sent: this.sent, skipped: this.skipped, errors: this.errors,
            limitedPercent: this.elapsedMs ? 100 * this.constrainedMs / this.elapsedMs : null,
            ageMs: last ? last.sentMs - last.atMs : null,
            medianMs, p95Ms: percentile(.95), p99Ms: percentile(.99), maxMs: percentile(1),
        }
    }

    snapshot() {
        return {
            mode: 'memory', hardwareWrites: 0, measuredNm: null, limits: simulationLimits,
            transitions: this.transitions, metrics: this.metrics(), commands: this.commands,
            reports: this.effect?.snapshot() ?? [],
        }
    }
}
