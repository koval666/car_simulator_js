import { setupAssistSettings } from '../ui/controls/assistSettings'
import { createWheelSettings } from '../ui/controls/wheelSettings'
import { setupHidPanel } from '../ui/diagnostics/hidPanel'
import { createTouch } from '../ui/controls/touch'
import { TiltPanel } from '../ui/controls/tiltPanel'
import { canSelectDirection, canSelectManualReverse } from '../simulation/driver'
import type { Display, Input } from '../simulation/simulationProtocol'
import type { setupLiveForcePanel } from '../ui/diagnostics/liveForcePanel'
import type { Session } from './session'

const element = (id: string) => document.getElementById(id)!

type Controls = {
    button(code: string, pressed?: boolean): void
    pause(): void
    pauseForInterruption(): void
    describeSettings(): void
    ffbRestriction(): string | undefined
    speed(): number
    diagnostics(): boolean
    closeGarage(): void
}

export function createInputController(session: Session,
    liveForce: ReturnType<typeof setupLiveForcePanel>,
    stopTorque: (reason: string) => void,
    controls: Controls) {

    const { button, pause, pauseForInterruption, describeSettings, ffbRestriction } = controls
    const scene = document.querySelector('section')!
    const settings = document.querySelector<HTMLDialogElement>('#settings')!
    const wheelSettings = createWheelSettings(() => {
        if (!wheelEnabled) return
        liveForce.stop('Состав устройств изменился')
        stopTorque('Состав устройств изменился')
    })
    const wheel = wheelSettings.input
    element('assignments').append(wheelSettings.panel)
    setupHidPanel(wheel.startProfileObservation)
    const dialog = document.querySelector<HTMLDialogElement>('#calibration')!
    const useWheel = document.querySelector<HTMLButtonElement>('#use-wheel')!
    let wheelEnabled = false
    const openAssists = document.querySelector<HTMLButtonElement>('#open-assists')!
    const touch = createTouch(button, () => tilt.requestCalibration())
    scene.append(touch.panel)
    const tilt = new TiltPanel(controls.speed, pauseForInterruption, finger => {
        if (finger || tilt.active) {
            wheelEnabled = false
            touchEnabled = true
        }
        updateInput()
    })
    let touchEnabled = matchMedia('(pointer: coarse)').matches
    function clearInput() {
        wheelSettings.clear()
        touch.clear()
    }

    function updateInput() {
        liveForce.stop('Смена ввода')
        stopTorque('Смена ввода')
        clearInput()
        const useTouch = touchEnabled && session.mode.kind === 'drive'
        if (!touchEnabled) tilt.disable()
        touch.setTilt(tilt.active)
        touch.panel.hidden = !useTouch
        element('tilt-steering').classList.toggle('active', tilt.active)
        element('keyboard').classList.toggle('active', !wheelEnabled && !touchEnabled)
        element('touch-help').hidden = !touchEnabled
        element('touch-options').hidden = !touchEnabled
        element('steering-option').hidden = wheelEnabled
        element('gyro-option').hidden = wheelEnabled

        document.querySelector('main')!.classList.toggle('touch-mode', useTouch)
        element('wheel').classList.toggle('active', wheelEnabled)
        element('touch').classList.toggle('active', touchEnabled && !tilt.active)
        if (settings.open) describeSettings()
    }
    element('touch-options').onclick = () => {
        pauseForInterruption()
        document.querySelector<HTMLDialogElement>('#touch-settings')!.showModal()
    }
    element('tilt-steering').onclick = () => tilt.requestCalibration()
    element('keyboard').onclick = () => selectWheel(false)
    element('touch').onclick = () => {
        tilt.disable()
        wheelEnabled = false
        touchEnabled = true
        updateInput()
    }
    element('wheel').onclick = () => {
        pause()
        dialog.showModal()
        dialog.scrollTop = 0
    }
    element('close-wheel').onclick = () => dialog.close()
    dialog.addEventListener('close', wheelSettings.clear)
    function selectWheel(enabled: boolean) {
        wheelEnabled = enabled
        touchEnabled = false
        updateInput()
        dialog.close()
    }
    useWheel.onclick = () => {
        if (wheel.connected) selectWheel(true)
    }
    element('use-keys').onclick = () => selectWheel(false)

    function steeringSource() {
        return wheelEnabled ? 'wheel' : !touchEnabled ? 'keyboard' : tilt.active ? 'tilt' : 'touch'
    }

    function sampleInput(): Input | undefined {
        const polled = dialog.open || wheelEnabled
        if (polled) {
            wheelSettings.poll(!session.paused && session.mode.kind === 'drive')
            liveForce.poll()
            useWheel.disabled = !wheel.connected
            if (wheelEnabled && !wheel.connected) {
                stopTorque('Руль отключён')
                wheelEnabled = false
                pauseForInterruption()
                updateInput()
                controls.closeGarage()
                if (!dialog.open) dialog.showModal()
                return
            }
        }

        if (wheelEnabled) {
            const shift = wheel.takeShift()
            if (shift) button(shift)
        }
        const axes = touchEnabled ? touch.sample() : wheelEnabled ? wheel.sample() : undefined
        if (axes && tilt.active) axes.steering = tilt.travel
        return {
            axes, rawAxis: wheelEnabled ? wheel.steering : null,
            steeringSource: steeringSource(),
            steeringAssist: !wheelEnabled && steeringAssist.checked,
            steeringGyro: !wheelEnabled && steeringGyro.checked,
            tilt: tilt.active ? tilt.response : undefined,
            autoClutch: autoClutch.checked, autoShift: autoShift.checked,
            restriction: ffbRestriction(), polled, diagnostics: controls.diagnostics(), liveForce: liveForce.driving
        }
    }

    const { autoClutch, autoShift, steeringAssist, steeringGyro, restoreAssistSettings } = setupAssistSettings()

    function refreshVehicle() {
        restoreAssistSettings()
        updateInput()
    }

    function describe() {
        const controls = { wheel: 'Руль', tilt: 'Наклоном', touch: 'Пальцем', keyboard: 'Клавиатура' }
        element('controls-menu').querySelector('small')!.textContent = controls[steeringSource()]
        const assists = [autoClutch, autoShift, steeringAssist, steeringGyro]
        const available = wheelEnabled ? assists.slice(0, 2) : assists
        openAssists.querySelector('small')!.textContent = 'Включено ' + available.filter(item => item.checked).length + ' из ' + available.length
    }

    function displayTouch(frame: Display) {
        if (!touch.panel.hidden) {
            const { speed, linear, drive } = frame.instruments
            const canChange = canSelectDirection(speed, Math.hypot(linear[0], linear[2]))
            const reverse = autoShift.checked ? canChange : canSelectManualReverse(speed)
            const forward = (!autoShift.checked && speed >= 0) || canChange
            const visible = reverse || (speed < 0 && forward)
            touch.updateButtons(autoShift.checked, autoClutch.checked, { visible, reverse, forward }, drive.stalled || drive.cranking)
            touch.showSteering(frame.current.pose.steering, tilt.active ? tilt.target : undefined)
        }
    }

    return {
        clearInput, updateInput, sampleInput, steeringSource, describe, displayTouch, refreshVehicle,
        get autoShift() { return autoShift.checked },
        get autoClutch() { return autoClutch.checked },
        get wheelEnabled() { return wheelEnabled },
        get touchEnabled() { return touchEnabled },
        get polling() { return dialog.open || wheelEnabled },
        get steeringConfirmed() { return wheel.steeringConfirmed },
        get simucubeSteering() { return wheel.simucubeSteering },
        interrupt() { tilt.interrupt() }
    }
}
