import { nowMs } from './clock'
import { HidAccess } from './hidAccess'
import type { HidDevice } from './hidReport'
import { maxForcePercent, SimucubeConstantForce } from './simucubeConstantForce'
import type { Display } from './simulationProtocol'

export type ForceMode = 'drive' | 'keyboard' | 'positive' | 'negative'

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
    mode: ForceMode,
    invert: boolean,
    drivePercent: number,
    signal: AbortSignal,
    restriction: () => string | undefined,
    readFrame: () => Display | undefined,
    show: (message: string) => void) {

    const driving = !isPulse(mode)
    const limitPercent = driving ? drivePercent : 2
    const limit = limitPercent * 100
    const access = new HidAccess(device, () => {})
    const effect = new SimucubeConstantForce(device, 'live')
    let stage = 'Блокировка FFB'
    let deadline = nowMs() + 3000
    let starts = 0
    let peak = 0
    let lastStatus = 0
    const commands: { dueMs: number, units: number, sentMs: number, startMs: number }[] = []
    const cleanup: string[] = []
    let result = ''

    function check() {
        signal.throwIfAborted()
        const reason = restriction()
        if (reason) throw new Error(reason)
        if (nowMs() >= deadline) throw new Error('Истекло время ожидания')
    }

    async function play(units: number, dueMs: number) {
        check()
        if (Math.abs(units) > limit) throw new Error('Превышен предел сеанса')
        stage = 'Output 5 · ' + units
        const sentMs = nowMs()
        await effect.setMagnitude(units)
        check()
        stage = 'Output 10 · Start'
        await effect.start()
        commands.push({ dueMs, units, sentMs, startMs: nowMs() })
        if (commands.length > 500) commands.shift()
        starts++
        peak = Math.max(peak, Math.abs(units))
        check()
        if (nowMs() - lastStatus > 150) {
            show('Start × ' + starts + ' · команда ' + units + ' · пик ' + peak + ' из ' + limit)
            lastStatus = nowMs()
        }
    }

    async function stream() {
        let previousMs = nowMs()
        let units = 0
        let lastStep = -1
        while (true) {
            stage = 'Ожидание кадра'
            check()
            const frame = readFrame()
            if (!frame || !Number.isFinite(frame.steeringNm)) throw new Error('Нет расчёта момента')
            const { step, dueMs } = frame.current
            const expires = Math.min(dueMs, frame.steeringInputMs) + 50
            if (!Number.isFinite(expires) || expires <= nowMs()) throw new Error('Устарел расчёт или ввод руля')
            if (step !== lastStep) {
                deadline = expires
                const scaled = frame.steeringNm * (invert ? -1 : 1) * limit / 5
                const target = Math.round(Math.max(-limit, Math.min(limit, scaled)))
                const delta = Math.floor(Math.min(20, dueMs - previousMs) * limitPercent)
                if (delta > 0) {
                    units += Math.max(-delta, Math.min(delta, target - units))
                    await play(units, dueMs)
                    previousMs = dueMs
                    lastStep = step
                }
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
            await play(mode === 'positive' ? limit : -limit, nowMs())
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
                } catch {
                    errors.push(name)
                }
            }
            if (errors.length) throw new Error('Torque Off! Ошибка остановки · ' + errors.join(', '))
        }
    }

    try {
        if (limitPercent === 0) throw new Error('FFB в заезде выключен')
        if (!Number.isInteger(limitPercent) || limitPercent < 0 || limitPercent > maxForcePercent) {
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
            success, mode, invert, limitPercent, result, starts, peak, commands, cleanup,
            ...effect.snapshot(), access: access.snapshot(),
        }
    }
}
