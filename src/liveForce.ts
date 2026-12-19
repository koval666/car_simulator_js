import { nowMs } from './clock'
import { steeringLock } from './coupe'
import { SteeringFollower } from './steeringFollower'
import { HidAccess } from './hidAccess'
import type { HidDevice } from './hidReport'
import { hidFullScale, SimucubeConstantForce } from './simucubeConstantForce'
import type { Display } from './simulationProtocol'

export type ForceMode = 'drive' | 'follow' | 'positive' | 'negative'
export type WheelPosition = { actualDeg: number, halfRangeDeg: number }
type FollowSample = WheelPosition & { targetDeg: number, virtualDeg: number }
type LiveSettings = { mode: ForceMode, invert: boolean, gainPercent: number, peakPercent: number }
const referenceNm = 5
const pulseUnits = 200

export function isPulse(mode: ForceMode) {
    return mode === 'positive' || mode === 'negative'
}

function wait(ms: number, signal: AbortSignal) {
    return new Promise<void>(resolve => {
        const timer = window.setTimeout(done, ms)
        function done() {
            window.clearTimeout(timer)
            signal.removeEventListener('abort', done)
            resolve()
        }
        signal.addEventListener('abort', done, { once: true })
    })
}

export async function runLiveForce(device: HidDevice,
    settings: LiveSettings,
    signal: AbortSignal,
    restriction: () => string | undefined,
    readFrame: () => Display | undefined,
    readPosition: () => WheelPosition | undefined,
    show: (message: string) => void,
    record: (at: number, requestedUnits: number, units: number) => void) {

    const { mode, invert, gainPercent, peakPercent } = settings
    const driving = !isPulse(mode)
    const follower = mode === 'follow' ? new SteeringFollower() : undefined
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
    const commands: {
        dueMs: number, requestedUnits: number, units: number, sentMs: number, startMs: number, angles?: FollowSample
    }[] = []
    const cleanup: string[] = []
    let result = ''

    function check() {
        signal.throwIfAborted()
        const reason = restriction()
        if (reason) throw new Error(reason)
        if (nowMs() >= deadline) throw new Error('Истекло время ожидания')
    }

    async function play(requestedUnits: number, dueMs: number, angles?: FollowSample) {
        check()
        if (!Number.isFinite(requestedUnits)) throw new Error('Некорректный расчёт момента')
        const units = Math.max(-limit, Math.min(limit, requestedUnits))
        stage = 'Output 5 · ' + units
        const sentMs = nowMs()
        await effect.setMagnitude(units)
        check()
        stage = 'Output 10 · Start'
        await effect.start()
        const startMs = nowMs()
        commands.push({ dueMs, requestedUnits, units, sentMs, startMs, angles })
        if (commands.length > 500) commands.shift()
        starts++
        peak = Math.max(peak, Math.abs(units))
        requestedPeak = Math.max(requestedPeak, Math.abs(requestedUnits))
        record(startMs, requestedUnits, units)
        check()
        if (nowMs() - lastStatus > 150) {
            const prefix = angles ? 'Доворот' : 'Start × ' + starts
            show(prefix + ' · команда ' + units + ' из ±' + hidFullScale)
            lastStatus = nowMs()
        }
    }

    function followSample(frame: Display): FollowSample {
        const position = readPosition()
        if (!position) throw new Error('Нет откалиброванной оси A0 Simucube')
        const { actualDeg, halfRangeDeg } = position
        const virtualDeg = frame.current.pose.steering * steeringLock
        if (!Number.isFinite(virtualDeg) || !Number.isFinite(actualDeg) ||
            !Number.isFinite(halfRangeDeg) || halfRangeDeg < 45 || Math.abs(actualDeg) >= halfRangeDeg - 1) {
            throw new Error('Проверьте положение и полный ход руля')
        }
        if (starts === 0 && Math.max(Math.abs(actualDeg), Math.abs(virtualDeg)) > 5) {
            throw new Error('Перед доворотом верните оба руля в центр (±5°)')
        }
        const range = Math.min(steeringLock, halfRangeDeg - 5)
        const targetDeg = Math.max(-range, Math.min(range, virtualDeg))
        return { actualDeg, halfRangeDeg, virtualDeg, targetDeg }
    }

    async function stream() {
        const startedMs = nowMs()
        let lastStep = -1
        while (true) {
            stage = 'Ожидание кадра'
            check()
            const frame = readFrame()
            if (!frame) throw new Error('Нет кадра заезда')
            const { step, dueMs } = frame.current
            const expires = Math.min(dueMs, frame.steeringInputMs) + 50
            if (!Number.isFinite(expires) || expires <= nowMs()) throw new Error('Устарел расчёт или ввод руля')
            if (step !== lastStep && dueMs > startedMs) {
                deadline = expires
                if (follower) {
                    const angles = followSample(frame)
                    const units = follower.update(angles.targetDeg, angles.actualDeg, nowMs())
                    await play(invert ? -units : units, dueMs, angles)
                } else {
                    await play(Math.round(frame.steeringNm * unitsPerNm), dueMs)
                }
                lastStep = step
            }
            await wait(4, signal)
        }
    }

    async function useBlock() {
        stage = 'Output 5 · ноль'
        try {
            await effect.writeZero()
            check()
            if (!access.canProbe) throw new Error('Состояние PID изменилось')
            stage = 'Output 1 · Constant Force'
            await effect.configure(driving ? 50 : 100)
            check()
            if (!access.canProbe) throw new Error('Обнаружено воспроизведение или ошибка PID')
            if (driving) return await stream()
            deadline = nowMs() + 50
            await play(mode === 'positive' ? pulseUnits : -pulseUnits, nowMs())
            await wait(100, signal)
        } finally {
            show('Остановка · ноль, Stop и освобождение блока')
            const errors: string[] = []
            for (const [name, send] of [
                ['ноль', () => effect.setMagnitude(0)],
                ['Stop', () => effect.stop()],
                ['освобождение', () => effect.release()],
            ] as const) {
                try {
                    await send()
                    cleanup.push(name)
                    if (name === 'ноль') record(nowMs(), 0, 0)
                } catch {
                    errors.push(name)
                }
            }
            if (errors.length) throw new Error('Torque Off! Ошибка остановки · ' + errors.join(', '))
        }
    }

    try {
        if (!Number.isInteger(peakPercent) || peakPercent <= 0 || peakPercent > 100) {
            throw new Error('Для запуска укажите предел пика от 1 до 100%')
        }
        if (mode === 'drive' && gainPercent === 0) throw new Error('FFB в заезде выключен')
        if (mode === 'drive' && (!Number.isInteger(gainPercent) || gainPercent < 0 || gainPercent > 100)) {
            throw new Error('Недопустимый уровень FFB')
        }
        await navigator.locks.request('car-simulator-ffb', { ifAvailable: true }, async lock => {
            if (!lock || !access.canOpen) throw new Error('FFB занят')
            check()
            stage = 'Открытие WebHID'
            await access.open()
            try {
                check()
                if (!access.canReadPool) throw new Error(access.summary())
                stage = 'Feature 7 · PID Pool'
                await access.requestPool()
                check()
                if (!access.canProbe) throw new Error(access.summary())
                stage = 'Feature 5 · выделение'
                await effect.allocate()
                stage = 'Feature 6 · ответ'
                await effect.readBlock()
                effect.acceptBlock()
                await useBlock()
            } finally {
                await access.close('user')
                if (device.opened) throw new Error('Torque Off! Интерфейс остался открыт')
            }
        })
        signal.throwIfAborted()
        result = 'WebHID · Start, ноль, Stop и освобождение отправлены. Проверьте отклик.'
    } catch (error) {
        result = stage + ' · ' + (error instanceof Error ? error.message : String(error)) +
            ' · Start × ' + starts + ' · пик ' + peak
        show(result)
        return snapshot(false)
    }
    show(result)
    return snapshot(true)

    function snapshot(success: boolean) {
        return {
            success, mode, invert, gainPercent: mode === 'drive' ? gainPercent : null, peakPercent, requestedPeak,
            unitsPerNm: mode === 'drive' ? unitsPerNm : null, result, starts, peak, commands, cleanup,
            ...effect.snapshot(), access: access.snapshot(),
        }
    }
}
