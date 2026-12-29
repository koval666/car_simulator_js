import { setupFfbLab } from '../ui/diagnostics/ffbLab'
import { createTorqueMonitor } from '../ui/diagnostics/torqueMonitor'
import { createTrials } from './trialPanel'
import { updateDiagnostics } from './telemetryPanel'
import type { TorqueRequest, TorqueResponse } from '../ffb/torqueWorker'
import type { Mode } from '../simulation/simulationProtocol'

type Actions = {
    pauseForPanel(): void
    panelClosed(): void
    startTrial(mode: Extract<Mode, { kind: 'trial' }>): void
    reset(): void
}

export function createPanels(restriction: () => string | undefined,
    send: (data: TorqueRequest) => void,
    actions: Actions) {

    const trials = createTrials()
    function createForcePanels() {
        const torque = createTorqueMonitor(restriction, send)
        const lab = setupFfbLab(torque.readSignal)
        document.getElementById('open-ffb-lab')!.onclick = () => {
            actions.pauseForPanel()
            lab.open()
            send({ type: 'frame' })
        }
        lab.dialog.onclose = actions.panelClosed
        function receive(data: TorqueResponse) {
            torque.receive(data)
            if (data.type === 'frame' && lab.dialog.open) lab.refreshSignal()
        }
        return { torque, receive }
    }

    document.getElementById('test-lanes')!.onclick = () => {
        actions.pauseForPanel()
        trials.open()
    }
    trials.dialog.onclose = () => {
        if (trials.dialog.returnValue === 'start') actions.startTrial({ kind: 'trial', ...trials.read() })
        else if (trials.dialog.returnValue === 'drive') actions.reset()
        else actions.panelClosed()
    }

    return { createForcePanels, showReport: trials.open, updateDiagnostics }
}
