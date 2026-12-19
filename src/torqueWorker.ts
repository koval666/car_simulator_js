import { nowMs, stepsPerSecond } from './clock'
import type { Dynamics } from './dynamics'
import type { StepTiming } from './ffbMetrics'
import { FfbSimulation, simulationLimits } from './ffbSimulation'
import { previewRate, TorqueAnalysis } from './torqueAnalysis'

declare const __GAME_VERSION__: string

export type TorqueRequest =
    | { type: 'prepare', restriction?: string }
    | { type: 'start', sessionId: number, restriction?: string }
    | { type: 'stop', reason: string }
    | { type: 'preview', smoothingPercent: number, limitNm: number | null }
    | { type: 'frame' | 'log' }

export type TorqueResponse =
    | { type: 'frame', data: ReturnType<TorqueDiagnostics['frame']> }
    | { type: 'log', data: ReturnType<TorqueDiagnostics['log']> }

function contactSample(car: Dynamics, index: 0 | 1) {
    const { load, work } = car.wheels[index]
    const torque = index === 0 ? car.steeringTorque.left : car.steeringTorque.right
    return { ...torque, loadN: load, contactAfterStep: load > 0, curbShare: work.curbShare }
}

class TorqueDiagnostics {
    private readonly analysis = new TorqueAnalysis()
    private readonly limited = new Float64Array(this.analysis.raw.length).fill(NaN)
    private readonly sent = new Float64Array(this.analysis.raw.length).fill(NaN)
    private readonly output = new Float64Array(this.analysis.raw.length).fill(NaN)
    private smoothingPercent = 50
    private previewLimitNm: number | null = null
    private source = 'Свободный заезд'
    private startMs = nowMs()
    private steps = 0
    private frames = 0
    private polls = 0
    private physicsHz = 0
    private pollingHz = 0
    private frameHz = 0
    originMs?: number

    constructor() {
        this.configure(this.smoothingPercent, this.previewLimitNm)
    }

    configure(amount: number, limitNm: number | null) {
        this.smoothingPercent = amount
        this.previewLimitNm = limitNm
        this.analysis.configure(limitNm ?? Infinity, previewRate(amount))
    }

    reset(source: string) {
        this.source = source
        this.originMs = undefined
        this.analysis.reset()
        this.clearOutput()
        this.steps = this.frames = this.polls = this.physicsHz = this.pollingHz = this.frameHz = 0
        this.startMs = nowMs()
    }

    clearOutput() {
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
        const { totalNm } = car.steeringTorque
        this.originMs = timing.dueMs - timing.step * 1000 / stepsPerSecond
        this.analysis.sample({
            atMs: timing.completedMs, inputMs: timing.inputMs, dueMs: timing.dueMs,
            rawNm: totalNm, rawAxis, steering, firstInBatch: timing.first, speedMps: car.speed,
            left: contactSample(car,0), right: contactSample(car,1),
        })
        simulation.sample(totalNm, timing)
        const command = simulation.command
        this.limited[cursor] = simulation.limitedNm ?? NaN
        this.sent[cursor] = command ? command.logical / simulationLimits.unitsPerNm : NaN
        this.output[cursor] = simulation.outputNm ?? NaN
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
            limited: this.limited, sent: this.sent, output: this.output,
            sessionId: simulation.sessionId, state: simulation.state, reason: simulation.reason,
            limitedNm: simulation.limitedNm, sentNm: command ? command.logical / simulationLimits.unitsPerNm : null,
            physicsHz: this.physicsHz, pollingHz: this.pollingHz, frameHz: this.frameHz,
            metrics: simulation.metrics(),
        }
    }

    log(simulation: FfbSimulation) {
        this.rates(nowMs())
        const { count, cursor, raw, preview, recent } = this.analysis
        const samples = Array.from({ length: count }, (_, i) => {
            const index = (cursor+raw.length-count+i) % raw.length
            const { step, atMs, inputMs, dueMs, rawAxis, steering, firstInBatch, speedMps } = recent[index]
            return {
                step, atMs, inputMs, dueMs, rawAxis, steering, firstInBatch, speedMps,
                rawNm: raw[index], previewNm: preview[index],
                limitedNm: this.limited[index], sentNm: this.sent[index], outputNm: this.output[index],
            }
        })
        return {
            gameVersion: typeof __GAME_VERSION__ === 'string' ? __GAME_VERSION__ : 'неизвестна',
            physicsHz: this.physicsHz, pollingHz: this.pollingHz, frameHz: this.frameHz,
            smoothingPercent: this.smoothingPercent, previewLimitNm: this.previewLimitNm,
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
                if (simulation.tryStart(diagnostics.originMs!, request.sessionId)) diagnostics.clearOutput()
                break
            case 'stop':
                simulation.stop(request.reason)
                break
            case 'preview':
                diagnostics.configure(request.smoothingPercent, request.limitNm)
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
