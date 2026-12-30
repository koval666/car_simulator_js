import { nowMs, stepsPerSecond } from '../simulation/clock'
import type { Dynamics } from '../physics/dynamics'
import type { WheelTorque } from '../physics/steeringTorque'
import type { StepTiming } from './ffbMetrics'
import { FfbSimulation, simulationLimits } from './diagnostics/ffbSimulation'
import { TorqueAnalysis } from './torqueAnalysis'
import { validTorqueSettings, type SimulationSettings, type TorqueSettings } from './torqueSignal'

declare const __GAME_VERSION__: string

export type TorqueRequest =
    | { type: 'prepare', restriction?: string }
    | { type: 'start', sessionId: number, settings: SimulationSettings, restriction?: string }
    | { type: 'stop', reason: string }
    | { type: 'preview', settings: TorqueSettings, limitNm: number | null }
    | { type: 'frame' | 'log' }

export type TorqueResponse =
    | { type: 'frame', data: ReturnType<TorqueDiagnostics['frame']> }
    | { type: 'log', data: ReturnType<TorqueDiagnostics['log']> }

function contactSample(car: Dynamics, index: 0 | 1, torque: WheelTorque) {
    const { load, work } = car.wheels[index]
    return { ...torque, loadN: load, contactAfterStep: load > 0, curbShare: work.curbShare }
}

class TorqueDiagnostics {
    private readonly analysis = new TorqueAnalysis()
    private readonly limited = new Float64Array(this.analysis.raw.length).fill(NaN)
    private readonly sent = new Float64Array(this.analysis.raw.length).fill(NaN)
    private readonly output = new Float64Array(this.analysis.raw.length).fill(NaN)
    private source = 'Свободный заезд'
    private startMs = nowMs()
    private steps = 0
    private frames = 0
    private polls = 0
    private physicsHz = 0
    private pollingHz = 0
    private frameHz = 0
    originMs?: number

    configure(settings: TorqueSettings, limitNm: number | null, simulation: FfbSimulation) {
        if (!validTorqueSettings(settings) || (limitNm !== null && (!Number.isFinite(limitNm) || limitNm <= 0))) return
        this.analysis.configure(settings, limitNm)
        simulation.captureWindows(this.analysis.commandCenters())
    }

    reset(source: string) {
        this.source = source
        this.originMs = undefined
        this.analysis.reset()
        this.clearOutput()
        this.steps = this.frames = this.polls = this.physicsHz = this.pollingHz = this.frameHz = 0
        this.startMs = nowMs()
    }

    private clearOutput() {
        this.limited.fill(NaN)
        this.sent.fill(NaN)
        this.output.fill(NaN)
    }

    input(polled: boolean) {
        this.frames++
        if (polled) this.polls++
    }

    sample(car: Dynamics, steering: number, rawAxis: number | null, timing: StepTiming, simulation: FfbSimulation) {
        const { cursor } = this.analysis
        if (!car.steeringTorque) return
        const { totalNm, left, right } = car.steeringTorque
        const groundSpeedMps = Math.hypot(car.linear.x, car.linear.z)
        this.originMs = timing.dueMs - timing.step * 1000 / stepsPerSecond
        this.analysis.sample({
            sessionId: simulation.state === 'Включено' ? simulation.sessionId : null,
            atMs: timing.completedMs, inputMs: timing.inputMs, dueMs: timing.dueMs,
            rawNm: totalNm, rawAxis, steering, firstInBatch: timing.first, speedMps: car.speed, groundSpeedMps,
            left: contactSample(car,0,left), right: contactSample(car,1,right),
        })
        const outputNm = simulation.sample(totalNm, timing, this.analysis.commandCenters(), groundSpeedMps)
        const command = simulation.command
        this.limited[cursor] = simulation.limitedNm ?? NaN
        this.sent[cursor] = command ? command.logical / simulationLimits.unitsPerNm : NaN
        this.output[cursor] = outputNm ?? NaN
        this.steps++
    }

    rates(now: number) {
        const elapsedMs = now - this.startMs
        if (elapsedMs < 1000) return
        this.physicsHz = Math.round(this.steps * 1000 / elapsedMs)
        this.pollingHz = Math.round(this.polls * 1000 / elapsedMs)
        this.frameHz = Math.round(this.frames * 1000 / elapsedMs)
        this.steps = this.frames = this.polls = 0
        this.startMs = now
    }

    frame(simulation: FfbSimulation) {
        this.rates(nowMs())
        const { cursor, raw, preview } = this.analysis
        const command = simulation.command
        return {
            source: this.source, summary: this.analysis.summary(), cursor, raw, preview,
            previewSettings: this.analysis.previewSettings, limited: this.limited, sent: this.sent, output: this.output,
            sessionId: simulation.sessionId, state: simulation.state, reason: simulation.reason,
            limitedNm: simulation.limitedNm, sentNm: command ? command.logical / simulationLimits.unitsPerNm : null,
            physicsHz: this.physicsHz, pollingHz: this.pollingHz, frameHz: this.frameHz,
            metrics: simulation.metrics(),
        }
    }

    log(simulation: FfbSimulation) {
        this.rates(nowMs())
        const { count, cursor, raw, preview, recent, previewSettings } = this.analysis
        const finite = (value: number) => Number.isFinite(value) ? value : null
        const samples = Array.from({ length: count }, (_, i) => {
            const index = (cursor+raw.length-count+i) % raw.length
            const { step, sessionId, atMs, inputMs, dueMs, rawAxis, steering, firstInBatch, speedMps } = recent[index]
            return {
                step, sessionId, atMs, inputMs, dueMs, rawAxis, steering, firstInBatch, speedMps,
                groundSpeedMps: recent[index].groundSpeedMps,
                rawNm: finite(raw[index]), previewNm: finite(preview[index]),
                limitedNm: finite(this.limited[index]), sentNm: finite(this.sent[index]), outputNm: finite(this.output[index]),
            }
        })
        return {
            gameVersion: typeof __GAME_VERSION__ === 'string' ? __GAME_VERSION__ : 'неизвестна',
            physicsHz: this.physicsHz, pollingHz: this.pollingHz, frameHz: this.frameHz,
            previewSettings, smoothingPercent: previewSettings.smoothingPercent, previewLimitNm: previewSettings.limitNm,
            source: this.source, summary: this.analysis.summary(), samples,
            extremumWindows: this.analysis.extremumWindows(), simulation: simulation.snapshot(),
        }
    }
}

export function createTorqueWorker(send: (reply: TorqueResponse) => void, restriction: () => string | undefined) {
    const diagnostics = new TorqueDiagnostics()
    let inputRestriction: string | undefined
    let inputMs = -Infinity
    let simulation = new FfbSimulation(check)

    function check() {
        const reason = restriction() ?? inputRestriction
        if (reason) return reason
        if (nowMs() - inputMs >= simulationLimits.timeoutMs) return 'Нет свежего ввода'
        if (diagnostics.originMs === undefined) return 'Ожидание шага физики'
    }

    function reset(source: string) {
        simulation.stop('Сброс')
        simulation = new FfbSimulation(check)
        diagnostics.reset(source)
        inputMs = -Infinity
        inputRestriction = undefined
    }

    function handle(request: TorqueRequest) {
        switch (request.type) {
            case 'prepare':
                if (request.restriction) inputRestriction = request.restriction
                void simulation.prepare()
                break
            case 'start':
                if (request.restriction) inputRestriction = request.restriction
                simulation.tryStart(diagnostics.originMs!, request.sessionId, request.settings)
                break
            case 'stop':
                simulation.stop(request.reason)
                break
            case 'preview':
                if (simulation.state === 'Включено') break
                diagnostics.configure(request.settings, request.limitNm, simulation)
                return
            case 'log':
                send({ type: 'log', data: diagnostics.log(simulation) })
                return
        }
        send({ type: 'frame', data: diagnostics.frame(simulation) })
    }

    function input(reason: string | undefined, timeMs: number, polled: boolean) {
        if (timeMs < inputMs) return
        inputRestriction = reason
        inputMs = timeMs
        if (reason) simulation.stop(reason)
        simulation.frame(polled)
        diagnostics.input(polled)
    }

    function sample(car: Dynamics, steering: number, rawAxis: number | null, timing: StepTiming) {
        diagnostics.sample(car, steering, rawAxis, timing, simulation)
    }

    function tick(now: number, lag: number, timerFallback: boolean) {
        simulation.tick(now, lag, timerFallback)
    }

    return {
        reset, handle, sample, input, tick, stop: (reason: string) => simulation.stop(reason),
        get active() { return simulation.state === 'Включено' }
    }
}
