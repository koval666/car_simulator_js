import { forceHz, nowMs, stepsPerSecond } from '../simulation/clock'
import { LiveForceMetrics, type ForceLevels } from './liveForceMetrics'
import { filterTorque } from './torqueSignal'
import { HidAccess } from './hid/hidAccess'
import type { HidDevice } from './hid/hidReport'
import { hidFullScale, SimucubeConstantForce } from './hid/simucubeConstantForce'
import type { Display } from '../simulation/simulationProtocol'

export type ForceMode = 'drive' | 'positive' | 'negative'
type LiveSettings = {
    mode: ForceMode
    invert: boolean
    gainPercent: number
    peakPercent: number
    smoothingMs: number
    risePercentPerSecond: number
}
const stepsPerPeriod = stepsPerSecond / forceHz
const referenceNm = 5
const pulseUnits = 200

function limitRise(target: number, previous: number, percentPerSecond: number, elapsedMs: number) {
    if (!percentPerSecond || !target) return target
    const direction = Math.sign(target)
    const initial = Math.max(0, direction * previous)
    const period = Math.max(0, Math.min(elapsedMs, 1000 / forceHz))
    const increase = Math.floor(hidFullScale * percentPerSecond * period / 100000)
    return direction * Math.min(Math.abs(target), initial + increase)
}

export function isPulse(mode: ForceMode) {
    return mode === 'positive' || mode === 'negative'
}

function wait(ms: number, signal: AbortSignal, frames?: LiveFrames) {
    return new Promise<void>(resolve => {
        const timer = window.setTimeout(done, ms)
        function done() {
            if (frames) frames.wake = undefined
            window.clearTimeout(timer)
            signal.removeEventListener('abort', done)
            resolve()
        }
        signal.addEventListener('abort', done, { once: true })
        if (frames) frames.wake = done
    })
}

export class LiveFrames {
    wake?: () => void
    private streaming = false
    private latest?: { frame: Display, publishedMs: number, receivedMs: number, ackSentMs: number }
    private lastStep?: number

    constructor(readonly metrics: LiveForceMetrics) {}

    start() {
        this.streaming = true
    }

    stop() {
        this.streaming = false
        this.latest = undefined
    }

    accept(frame: Display, publishedMs: number, receivedMs: number) {
        if (!this.streaming) return
        const ackSentMs = nowMs()
        this.metrics.receive(frame, publishedMs, receivedMs)
        if (this.latest) this.metrics.superseded++
        this.latest = { frame, publishedMs, receivedMs, ackSentMs }
        this.wake?.()
    }

    take(lastDueMs: number) {
        const sample = this.latest
        if (!sample) return
        this.latest = undefined
        const { step, dueMs } = sample.frame.current
        if (dueMs <= lastDueMs || (this.lastStep !== undefined && step - this.lastStep < stepsPerPeriod)) {
            this.metrics.unchanged++
            return
        }
        if (this.lastStep !== undefined) {
            this.metrics.missedPeriods += Math.floor(step / stepsPerPeriod) - Math.floor(this.lastStep / stepsPerPeriod) - 1
        }
        this.lastStep = step
        return { ...sample, selectedMs: nowMs() }
    }
}

export async function runLiveForce(device: HidDevice,
    settings: LiveSettings,
    signal: AbortSignal,
    restriction: () => string | undefined,
    frames: LiveFrames,
    show: (message: string) => void,
    record: (at: number, levels: ForceLevels) => void) {

    const { metrics } = frames
    const { mode, invert, gainPercent, peakPercent, smoothingMs, risePercentPerSecond } = settings
    const driving = mode === 'drive'
    const limit = Math.round(hidFullScale * peakPercent / 100)
    const unitsPerNm = hidFullScale / referenceNm * (gainPercent / 100) * (invert ? -1 : 1)
    const access = new HidAccess(device, () => {})
    const effect = new SimucubeConstantForce(device, 'live')
    let stage = 'Блокировка FFB'
    let deadline = nowMs() + 3000
    let starts = 0
    let peak = 0
    let lastStatus = 0
    let requestedPeak = 0
    const { commands } = metrics
    const cleanup: string[] = []
    const cleanupLog: { name: string, sentMs: number, doneMs: number, error?: string }[] = []
    let stopReason: string | undefined
    let cleanupFailed = false
    let result = ''

    function check() {
        signal.throwIfAborted()
        const reason = restriction()
        if (reason) throw new Error(reason)
        if (nowMs() >= deadline) throw new Error('Истекло время ожидания')
    }

    async function play(requestedUnits: number,
        scaledUnits: number,
        dueMs: number,
        sample?: ReturnType<LiveFrames['take']>) {
        check()
        if (!Number.isFinite(requestedUnits)) throw new Error('Некорректный расчёт момента')
        const sentMs = nowMs()
        const previous = commands.at(-1)
        const peakLimitedUnits = Math.max(-limit, Math.min(limit, requestedUnits))
        const units = driving ? limitRise(peakLimitedUnits, previous?.units ?? 0, risePercentPerSecond,
            previous ? sentMs - previous.sentMs : 1000 / forceHz) : peakLimitedUnits
        const levels = { scaledUnits, requestedUnits, peakLimitedUnits, units }
        stage = 'Output 5: ' + units
        const frame = sample?.frame
        metrics.begin({
            ...frame?.forceTiming, publishedMs: sample?.publishedMs, receivedMs: sample?.receivedMs,
            ackSentMs: sample?.ackSentMs, selectedMs: sample?.selectedMs,
            step: frame?.current.step, inputMs: frame?.steeringInputMs, steeringNm: frame?.steeringNm,
            steering: frame?.current.pose.steering, forceDetails: frame?.forceDetails,
            dueMs, deadlineMs: deadline, ...levels, sentMs,
        })
        await effect.setMagnitude(units)
        metrics.magnitudeDone(nowMs())
        check()
        stage = 'Output 10: Start'
        metrics.starting(nowMs())
        await effect.start()
        const startMs = nowMs()
        metrics.complete(startMs)
        starts++
        peak = Math.max(peak, Math.abs(units))
        requestedPeak = Math.max(requestedPeak, Math.abs(requestedUnits))
        record(startMs, levels)
        check()
        if (nowMs() - lastStatus > 150) {
            const rate = metrics.output.hz
            show('Start × ' + starts + ': команда ' + units + ' из ±' + hidFullScale +
                (rate ? ': ' + rate.toFixed(1) + ' Гц' : ''))
            lastStatus = nowMs()
        }
    }

    async function stream() {
        frames.start()
        let lastDueMs = nowMs()
        deadline = lastDueMs + 50
        let filteredNm = 0
        while (true) {
            stage = 'Ожидание кадра'
            check()
            const sample = frames.take(lastDueMs)
            if (!sample) {
                await wait(Math.ceil(deadline - nowMs()), signal, frames)
                continue
            }
            const { frame } = sample
            if (frame.steeringNm === undefined || !Number.isFinite(frame.steeringNm)) throw new Error('Нет расчёта момента')
            if (frame.steeringInputMs === undefined) throw new Error('Нет ввода руля')
            const { dueMs } = frame.current
            const expires = Math.min(dueMs, frame.steeringInputMs) + 50
            if (!Number.isFinite(expires) || expires <= nowMs()) throw new Error('Устарел расчёт или ввод руля')
            deadline = expires
            filteredNm = filterTorque(frame.steeringNm, filteredNm, smoothingMs, dueMs - lastDueMs)
            lastDueMs = dueMs
            await play(Math.round(filteredNm * unitsPerNm), frame.steeringNm * unitsPerNm, dueMs, sample)
        }
    }

    async function useBlock() {
        stage = 'Output 5: ноль'
        try {
            await effect.writeZero()
            check()
            if (!access.canProbe) throw new Error('Состояние PID изменилось')
            stage = 'Output 1: Constant Force'
            await effect.configure(driving ? 50 : 100)
            check()
            if (!access.canProbe) throw new Error('Обнаружено воспроизведение или ошибка PID')
            show('Блок настроен: ожидание Start')
            if (driving) return await stream()
            deadline = nowMs() + 50
            const pulse = mode === 'positive' ? pulseUnits : -pulseUnits
            await play(pulse, pulse, nowMs())
            await wait(100, signal)
        } catch (error) {
            stopReason = String(error)
            if (metrics.pending) metrics.pending.failedMs = nowMs()
            throw error
        } finally {
            frames.stop()
            show('Остановка: ноль, Stop и освобождение блока')
            const errors: string[] = []
            for (const [name, send] of [
                ['ноль', () => effect.setMagnitude(0)],
                ['Stop', () => effect.stop()],
                ['освобождение', () => effect.release()],
            ] as const) {
                const sentMs = nowMs()
                try {
                    await send()
                    cleanupLog.push({ name, sentMs, doneMs: nowMs() })
                    cleanup.push(name)
                    if (name === 'ноль') record(nowMs(), { scaledUnits: 0, requestedUnits: 0, peakLimitedUnits: 0, units: 0 })
                } catch (error) {
                    cleanupLog.push({ name, sentMs, doneMs: nowMs(), error: String(error) })
                    errors.push(name)
                }
            }
            if (errors.length) {
                cleanupFailed = true
                throw new Error('Torque Off! Ошибка остановки: ' + errors.join(', '))
            }
        }
    }

    try {
        if (driving && (!Number.isInteger(risePercentPerSecond) || risePercentPerSecond < 0 ||
            risePercentPerSecond > 2500 || risePercentPerSecond % 50 !== 0)) {
            throw new Error('Недопустимый предел роста FFB')
        }
        if (driving && (!Number.isInteger(smoothingMs) || smoothingMs < 0 || smoothingMs > 10)) {
            throw new Error('Недопустимое сглаживание FFB')
        }
        if (!Number.isInteger(peakPercent) || peakPercent <= 0 || peakPercent > 100) {
            throw new Error('Для запуска укажите предел пика от 1 до 100%')
        }
        if (driving && gainPercent === 0) throw new Error('FFB в заезде выключен')
        if (driving && (!Number.isInteger(gainPercent) || gainPercent < 0 || gainPercent > 100)) {
            throw new Error('Недопустимый уровень FFB')
        }
        await navigator.locks.request('car-simulator-ffb', { ifAvailable: true }, async lock => {
            if (!lock || !access.canOpen) throw new Error('FFB занят')
            check()
            stage = 'Открытие WebHID'
            await access.open()
            const opened = device.opened
            try {
                check()
                if (!access.canReadPool) throw new Error(access.summary())
                stage = 'Feature 7: PID Pool'
                await access.requestPool()
                check()
                if (!access.canProbe) throw new Error(access.summary())
                stage = 'Feature 5: выделение'
                await effect.allocate()
                stage = 'Feature 6: ответ'
                await effect.readBlock()
                effect.acceptBlock()
                await useBlock()
            } finally {
                const sentMs = nowMs()
                await access.close('user')
                const doneMs = nowMs()
                cleanupLog.push({ name: 'close', sentMs, doneMs })
                const closeFailed = device.opened || (opened && !access.closedByUser)
                const delayed = doneMs - cleanupLog[0].sentMs >= 500
                cleanupFailed ||= closeFailed || delayed
                if (closeFailed) {
                    throw new Error('Torque Off! Ошибка закрытия WebHID')
                }
                if (delayed) throw new Error('Torque Off! Задержка остановки WebHID')
            }
        })
        signal.throwIfAborted()
        result = 'WebHID: Start, ноль, Stop и освобождение отправлены. Проверьте отклик.'
    } catch (error) {
        result = stage + ': ' + (error instanceof Error ? error.message : String(error)) +
            ': Start × ' + starts + ': пик ' + peak
        show(result)
        return snapshot(false)
    }
    show(result)
    return snapshot(true)

    function snapshot(success: boolean) {
        return {
            success, mode, invert, gainPercent: driving ? gainPercent : null, peakPercent, requestedPeak,
            risePercentPerSecond: driving ? risePercentPerSecond : null,
            smoothingMs: driving ? smoothingMs : null, metrics: metrics.summary(), cleanupLog, cleanupFailed,
            stopReason: stopReason ?? (signal.aborted ? String(signal.reason) : success ? null : result),
            unitsPerNm: driving ? unitsPerNm : null, result, starts, peak, commands, cleanup,
            ...effect.snapshot(), access: access.snapshot(),
        }
    }
}
