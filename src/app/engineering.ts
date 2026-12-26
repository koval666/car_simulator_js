import type { Session } from './session'
import type { createStand } from '../rendering/scene'
import type { Display, Mode } from '../simulation/simulationProtocol'
import type { TorqueResponse } from '../ffb/torqueWorker'
import type { TrialReport } from '../scenarios/trials'
import { restorePose } from '../simulation/telemetry'

const element = (id: string) => document.getElementById(id)!

export const engineeringAvailable = import.meta.env.DEV

type EngineeringActions = {
    ffbRestriction(): string | undefined
    pause(): void
    resume(): void
    reset(): void
    startTrial(mode: Extract<Mode, { kind: 'trial' }>): void
    pauseForInterruption(): void
    showError(reason: string, title: string): void
    refresh(active: boolean): void
}

export function createEngineering(session: Session,
    stand: ReturnType<typeof createStand>,
    actions: EngineeringActions) {

    const mainMenu = document.querySelector<HTMLDialogElement>('#start-screen')!
    const { ffbRestriction, pause, resume, reset, showError, pauseForInterruption } = actions
    let resumeOnClose = false
    let report: TrialReport | undefined
    let contactFrame: Display | undefined
    let diagnostics = false
    document.querySelector('main')!.classList.add('clean')
    stand.setDiagnostics(false)
    const engineeringRuns = element('engineering-runs')
    type Panels = ReturnType<typeof import('../engineering/panels').createPanels>
    let panels: Panels | undefined
    let openingPanels = false

    function stopTorque(reason: string) {
        if (panels) panels.torque.stop(reason)
        else session.send({ type: 'torque', data: { type: 'stop', reason } })
    }

    async function loadPanels() {
        const { createPanels } = await import('../engineering/panels')
        const tools = createPanels(ffbRestriction, data => session.send({ type: 'torque', data }), {
            pauseForPanel() {
                resumeOnClose = !session.paused
                pause()
            },
            panelClosed() {
                if (resumeOnClose) resume()
            },
            startTrial: actions.startTrial, reset
        })
        document.querySelector('aside')!.append(tools.torque.panel)
        if (session.generation) tools.torque.reset()
        return tools
    }

    async function toggleDiagnostics() {
        if (!engineeringAvailable || openingPanels || session.failed) return
        if (!panels) {
            openingPanels = true
            const generation = session.generation
            const home = mainMenu.open
            try {
                panels = await loadPanels()
            } catch {
                pauseForInterruption()
                showError('Повторите попытку или перезагрузите страницу.', 'НЕ УДАЛОСЬ ЗАГРУЗИТЬ ИНЖЕНЕРНЫЙ РЕЖИМ')
                return
            } finally {
                openingPanels = false
            }
            if (session.failed || session.pending || generation !== session.generation || home !== mainMenu.open) return
        }

        diagnostics = !diagnostics
        element('pause-hide').hidden = diagnostics
        engineeringRuns.hidden = !diagnostics
        document.querySelector('main')!.classList.toggle('clean', !diagnostics)
        element('diagnostics').classList.toggle('active', diagnostics)
        stand.setDiagnostics(diagnostics)
        element('diagnostics').textContent = diagnostics ? 'Скрыть данные · F3' : 'Инженерный режим · F3'
        element('home-engineering').classList.toggle('active', diagnostics)
        actions.refresh(diagnostics)
    }
    if (engineeringAvailable) {
        element('diagnostics').hidden = false
        element('home-engineering').onclick = toggleDiagnostics
        element('diagnostics').onclick = toggleDiagnostics
        element('leave-diagnostics').onclick = toggleDiagnostics
    }

    function frame(time: number) {
        if (panels && report && !document.querySelector('dialog[open]')) {
            resumeOnClose = false
            panels.showReport(report)
            report = undefined
        }
        panels?.torque.frame(time, diagnostics)
        if (diagnostics && panels && contactFrame) {
            const { instruments, acceleration, current } = contactFrame
            panels.updateDiagnostics(instruments, acceleration, restorePose(current.pose).orientation)
            contactFrame = undefined
        }
    }

    return {
        stopTorque, toggleDiagnostics, frame,
        get active() { return diagnostics },
        receive(data: TorqueResponse) { panels?.receive(data) },
        accept(data: Display) { if (data.instruments.wheels) contactFrame = data },
        finish(result?: TrialReport) { report = result },
        preventPanelResume() { resumeOnClose = false },
        reset() {
            report = contactFrame = undefined
            panels?.torque.reset()
        }
    }
}
