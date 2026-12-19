import { forceHz, nowMs, stepsPerSecond } from './clock'
import { FfbMetrics, type IssuedCommand, type SkipReason, type StepTiming, type TorqueCommand } from './ffbMetrics'
import { CommandWindows, type CommandCenters } from './ffbWindows'
import {
    defaultSimulationSettings, lowSpeedFactor, scaleTorque, smoothTorque, validSimulationSettings, type SimulationSettings,
} from './torqueSignal'
import { MemoryEffect, virtualEncoding } from './ffbReports'

export const simulationLimits = Object.freeze({
    maxNm: 1,
    slewNmPerSecond: 10,
    unitsPerNm: 1000,
    forceHz,
    periodMs: 1000 / forceHz,
    timeoutMs: 50,
})

type State = 'Выключено' | 'Проверка' | 'Готово' | 'Включено' | 'Заблокировано'
type Sample = Pick<TorqueCommand, 'session' | 'step' | 'inputMs' | 'dueMs' | 'atMs' | 'deadlineMs' |
    'groundSpeedMps' | 'rawNm' | 'scaledNm' | 'lowSpeedFactor' | 'adjustedNm' | 'requestedNm'>
type Session = {
    id: number
    unlock?: () => void
    nextMs: number
    effect?: MemoryEffect
    latest?: Sample
    previous?: TorqueCommand
    pending?: IssuedCommand
    requestedNm: number
}

const { maxNm, slewNmPerSecond, unitsPerNm, periodMs, timeoutMs } = simulationLimits

function limit(sample: Sample, now: number, previous?: TorqueCommand): IssuedCommand {
    const elapsed = previous ? now - previous.sentMs : 0
    if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed > timeoutMs) {
        throw new Error('Скачок интервала отправки')
    }

    const last = previous?.logical ?? 0
    const maxStep = Math.floor(slewNmPerSecond * unitsPerNm * elapsed / 1000)
    const targetNm = Math.max(-maxNm, Math.min(maxNm, sample.requestedNm))
    const limited = Math.max(last - maxStep, Math.min(last + maxStep, targetNm * unitsPerNm))
    const logical = Math.trunc(limited)
    const limitedNm = limited / unitsPerNm
    return { ...sample, sentMs: now, targetNm, limitedNm, logical }
}

export class FfbSimulation {
    private readonly restriction: () => string | undefined
    private serial = 0
    private session?: Session
    private effect?: MemoryEffect
    private commands: TorqueCommand[] = []
    private transitions: { session: number, atMs: number, state: State, reason: string }[] = []
    private readonly windows = new CommandWindows()
    private settings: SimulationSettings | null = null
    private keyboardDemo = false
    private originMs = 0
    private statistics?: FfbMetrics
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

    get sessionId() { return this.serial }

    captureWindows(centers: CommandCenters) {
        this.windows.capture(centers)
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
        this.transitions.push({ session: this.serial, atMs: nowMs(), state, reason })
        if (this.transitions.length > 100) this.transitions.shift()
    }

    async prepare() {
        if (this.session) return

        const session: Session = { id: ++this.serial, nextMs: Infinity, requestedNm: 0 }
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

    tryStart(originMs: number,
        sessionId: number,
        settings: SimulationSettings = defaultSimulationSettings,
        keyboardDemo = false): boolean {
        const session = this.session
        if (!session || session.id !== sessionId || this.state !== 'Готово') return false

        const reason = this.restriction()
        if (reason) {
            this.block(reason)
            return false
        }

        if (!Number.isFinite(originMs) || !validSimulationSettings(settings)) {
            this.block('Некорректные параметры имитации')
            return false
        }

        try {
            this.effect = session.effect = new MemoryEffect()
        } catch (error) {
            this.fail(error)
            return false
        }

        this.commands = []
        this.errors = this.sent = this.starts = 0
        this.totalAgeMs = this.maxAgeMs = 0
        this.settings = Object.freeze({ ...settings })
        this.keyboardDemo = keyboardDemo
        this.originMs = originMs
        const now = nowMs()
        this.statistics = new FfbMetrics(now)
        this.windows.captureOutputOpposite(null, null, null)
        this.transition('Включено')
        session.nextMs = originMs + (Math.floor((now - originMs) / periodMs) + 1) * periodMs
        void this.dispatch(session, {
            session: session.id, step: null, inputMs: now, dueMs: now, atMs: now, deadlineMs: now,
            groundSpeedMps: null, rawNm: 0, scaledNm: 0, lowSpeedFactor: null, adjustedNm: 0, requestedNm: 0,
        }, now)
        return session === this.session
    }

    frame(polled: boolean) {
        if (this.session?.effect) this.statistics!.frame(polled)
    }

    sample(rawNm: number, timing: StepTiming, centers: CommandCenters, groundSpeedMps: number) {
        const session = this.session
        const now = nowMs()
        const outputNm = session?.effect ? session.effect.state(now).output / unitsPerNm : null
        this.windows.sample(timing, session?.effect ? session.id : null, session?.effect ? this.settings : null,
            now, outputNm, rawNm, groundSpeedMps, session?.pending ?? session?.previous)
        this.captureWindows(centers)
        if (!session?.effect || outputNm === null) return outputNm

        const { step, inputMs, dueMs, completedMs } = timing
        if (!Number.isFinite(rawNm) || !Number.isFinite(groundSpeedMps) ||
            !Number.isFinite(completedMs) || !Number.isFinite(inputMs) ||
            !Number.isFinite(dueMs) || completedMs < (session.latest?.atMs ?? 0) || completedMs > now) {
            this.fail(new Error('Некорректный образец момента'))
            return null
        }

        const statistics = this.statistics!
        statistics.sample(timing, rawNm, outputNm)
        this.windows.captureOutputOpposite(statistics.longestOutputOppositeStep,
            statistics.longestOutputOppositeEndStep, statistics.currentOutputOppositeStep)

        const settings = this.settings!
        const scaledNm = scaleTorque(rawNm, settings.gainPercent)
        const factor = lowSpeedFactor(groundSpeedMps, settings)
        const adjustedNm = scaledNm * factor
        const requestedNm = smoothTorque(adjustedNm, session.requestedNm, settings.smoothingPercent)
        if (!Number.isFinite(requestedNm)) {
            this.fail(new Error('Некорректный запрос момента'))
            return null
        }
        session.requestedNm = requestedNm

        const phase = (stepsPerSecond - step * forceHz % stepsPerSecond) % stepsPerSecond
        if (phase < forceHz) {
            const deadlineMs = dueMs + phase * periodMs / stepsPerSecond
            session.latest = {
                session: session.id, step, inputMs, dueMs, atMs: completedMs, deadlineMs,
                groundSpeedMps, rawNm, scaledNm, lowSpeedFactor: factor, adjustedNm, requestedNm,
            }
        }
        return outputNm
    }

    private skip(reason: SkipReason, count: number, atMs: number, deadlineMs: number) {
        const event = this.statistics!.skip(reason, count, atMs, deadlineMs)
        this.windows.skip(this.serial, this.originMs, event)
    }

    tick(now: number, lagMs: number, timerFallback: boolean) {
        const session = this.session
        if (!session) return
        const reason = this.restriction()
        if (reason) return this.stop(reason)
        if (!session.effect) return

        const stats = this.statistics!
        stats.timerFallback(timerFallback, now)
        if (now < session.nextMs) return
        const missed = Math.floor((now - session.nextMs) / periodMs)
        if (missed) {
            this.skip('timer', missed, now, session.nextMs)
            session.nextMs += missed * periodMs
        }
        const deadlineMs = session.nextMs
        const sample = session.latest
        if (lagMs > 0 && !session.pending && (!sample || sample.deadlineMs < deadlineMs - .001)) return

        session.nextMs = deadlineMs + periodMs
        if (sample && sample.deadlineMs <= deadlineMs + .001) session.latest = undefined
        const last = session.pending ?? session.previous
        if (last && now - last.sentMs >= timeoutMs) {
            this.skip('expired', 1, now, deadlineMs)
            return this.fail(new Error(session.pending ? 'Нет ответа' : 'Нет свежей команды'))
        }
        if (session.pending) {
            const waitingStart = session.pending.sentMs === session.previous?.sentMs
            return this.skip(waitingStart ? 'pendingStart' : 'pendingMagnitude', 1, now, deadlineMs)
        }
        if (!sample || sample.deadlineMs > deadlineMs + .001) return this.skip('noSample', 1, now, deadlineMs)
        if (sample.session !== session.id) return this.skip('foreignSession', 1, now, deadlineMs)
        if (Math.abs(sample.deadlineMs - deadlineMs) > .001) return this.skip('expired', 1, now, deadlineMs)
        if (now >= sample.dueMs + timeoutMs || now >= sample.inputMs + timeoutMs) {
            this.skip('expired', 1, now, deadlineMs)
            return this.fail(new Error('Устаревший образец'))
        }

        void this.dispatch(session, sample, now)
    }

    private async dispatch(session: Session, sample: Sample, now: number) {
        if (!session.effect) return
        try {
            const command = limit(sample, now, session.previous)
            if (sample.step !== null) this.statistics!.issue()
            this.windows.issue(command)
            session.pending = command
            const validUntilMs = command.dueMs + timeoutMs
            const renewByMs = session.effect.state(now).expiresMs
            await session.effect.setMagnitude(command.logical, validUntilMs)
            const acknowledgedMs = nowMs()
            if (!this.acceptResponse(session, validUntilMs, acknowledgedMs)) return

            const confirmed = Object.assign(command, { acknowledgedMs })
            this.recordCommand(session, confirmed)
            confirmed.startSentMs = nowMs()
            const playback = await session.effect.start(validUntilMs, renewByMs)
            const startAcknowledgedMs = nowMs()
            if (!this.acceptResponse(session, validUntilMs, startAcknowledgedMs)) return

            confirmed.startMs = playback.startMs
            confirmed.expiresMs = playback.expiresMs
            confirmed.startAcknowledgedMs = startAcknowledgedMs
            this.statistics!.started(confirmed)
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

    private recordCommand(session: Session, command: TorqueCommand) {
        session.previous = command
        this.statistics!.command(command)
        this.sent++
        this.commands.push(command)
        if (this.commands.length > 1000) this.commands.shift()

        const age = command.sentMs - command.atMs
        this.totalAgeMs += age
        this.maxAgeMs = Math.max(this.maxAgeMs, age)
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
        if (session.effect) {
            const now = nowMs()
            if (now >= session.nextMs) {
                const missed = Math.floor((now - session.nextMs) / periodMs)
                if (missed) this.skip('timer', missed, now, session.nextMs)
                this.skip('stop', 1, now, session.nextMs + missed * periodMs)
            }
            this.statistics!.stop(now)
            this.windows.stopSession()
        }
        session.effect?.release()
        session.unlock?.()
    }

    metrics() {
        const now = nowMs()
        const wheel = this.effect?.state(now)
        const limits = this.statistics?.limits() ?? null
        const intervals = this.commands.slice(1).map((command, i) => command.sentMs - this.commands[i].sentMs)
        intervals.sort((a,b) => a-b)
        const percentile = (p: number) => intervals[Math.ceil(p*intervals.length)-1] ?? null
        const last = this.commands.at(-1)
        const cutoffMs = (this.statistics?.measuredUntilMs(now) ?? now) - 1000
        const sendHz = this.commands.filter(command => command.sentMs > cutoffMs).length
        const mid = Math.floor(intervals.length / 2)
        const medianMs = intervals.length && intervals.length % 2 === 0
            ? (intervals[mid-1] + intervals[mid]) / 2 : percentile(.5)
        return {
            sessionRates: this.statistics?.rates(now) ?? null,
            outputOpposite: this.statistics?.outputOpposite() ?? null,
            sendHz, sent: this.sent, skipped: this.statistics?.skipped ?? 0, errors: this.errors,
            settings: this.settings, limits, limitedPercent: limits?.either.timePercent ?? null,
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
            settings: this.settings, keyboardDemo: this.keyboardDemo, commandWindows: this.windows.snapshot(),
            encoding: virtualEncoding, effectMode: 'timed', restart: 'each-fresh-command', wheel,
            sessionId: this.commands.at(-1)?.session ?? null, session: this.statistics?.summary(nowMs()) ?? null,
            transitions: [...this.transitions], metrics, commands: this.commands.map(command => ({ ...command })),
            reports: this.effect?.snapshot() ?? [],
        }
    }
}
