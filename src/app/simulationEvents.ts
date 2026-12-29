import type { Session } from './session'
import type { createDriveController } from './driveController'
import type { createEngineering } from './engineering'
import type { setupLiveForcePanel } from '../ui/diagnostics/liveForcePanel'
import type { Sound } from '../audio/sound'
import type { Display, FromSimulation, Interruption } from '../simulation/simulationProtocol'
import { nowMs } from '../simulation/clock'
import { currentDrive, recordGameEvent } from './analytics'

type Events = {
    ready(message: Extract<FromSimulation, { type: 'ready' }>): void
    acceptDisplay(data: Display): void
    clearInput(): void
    restoreInterface(): void
    showError(reason: string, title?: string, interruption?: Interruption): void
}

export function simulationEvents(session: Session,
    drive: ReturnType<typeof createDriveController>,
    engineering: ReturnType<typeof createEngineering>,
    liveForce: ReturnType<typeof setupLiveForcePanel>,
    sound: Sound,
    events: Events) {

    const mainMenu = document.querySelector<HTMLDialogElement>('#start-screen')!
    const start = document.querySelector<HTMLButtonElement>('#start')!
    const runs = document.querySelector<HTMLSelectElement>('#runs')!
    const { ready, acceptDisplay, clearInput, restoreInterface, showError } = events
    const { cancelPreparation, discardPreparation, reset } = drive

    return function receive(message: FromSimulation) {
        if (message.type === 'maneuvers') {
            runs.options.length = 1
            message.names.forEach((name, i) => runs.add(new Option(name, String(i))))
            runs.value = ''
            runs.disabled = start.hidden
            return
        }
        const pending = session.pending
        if (message.generation === pending?.generation) {
            if (message.type === 'prepared') {
                cancelPreparation.hidden = true
                session.commit()
            } else if (message.type === 'ready') ready(message)
            else if (message.type === 'error') {
                if (pending.mode.kind === 'drive' && pending.area.track) {
                    recordGameEvent('track_load_error', { track: pending.area.track.entry.slug, stage: 'simulation' })
                }
                const replay = pending.mode.kind === 'replay'
                discardPreparation()
                showError(message.reason, replay ? 'ПОВТОР НЕДОСТУПЕН' : 'НЕ УДАЛОСЬ ПОДГОТОВИТЬ ЗАЕЗД')
            }
            return
        }
        if (message.generation !== session.generation || pending?.stage === 'committing') return
        switch (message.type) {
            case 'snapshots': {
                const receivedMs = nowMs()
                const track = message.data.results && session.timedTrack
                if (track && session.mode.kind === 'drive' && !session.multiplayer && message.data.results) {
                    for (const result of message.data.results) {
                        if (!result.invalid) recordGameEvent('lap_completed', { track: track.entry.slug })
                    }
                }
                acceptDisplay(message.data)
                session.send({ type: 'received' })
                if (!message.paused) liveForce.accept(message.data, message.timeMs, receivedMs)
                break
            }
            case 'state':
                if (message.paused) liveForce.stop('Симуляция остановлена')
                session.receiveState(message.paused)
                sound.pause(session.paused)
                if (message.interruption) {
                    currentDrive?.recordInterruption(message.interruption)
                    clearInput()
                    engineering.preventPanelResume()
                    showError(message.interruption.reason, undefined, message.interruption)
                }
                break
            case 'finished':
                restoreInterface()
                liveForce.stop('Заезд завершён')
                session.finish()
                engineering.finish(message.result)
                sound.pause(true)
                break
            case 'reset':
                if (!session.pending && !mainMenu.open) reset(0, 0, message.continueDriving)
                break
            case 'torque':
                engineering.receive(message.data)
                break
        }
    }
}
