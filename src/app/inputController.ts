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
    setWheelForceFeedback(enabled: boolean): void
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
        if (!controller) return
        liveForce.stop('Состав устройств изменился')
        stopTorque('Состав устройств изменился')
    })
    const wheel = wheelSettings.input
    element('assignments').append(wheelSettings.panel)
    const hidPanel = document.querySelector<HTMLElement>('.hid-panel')!
    let hidInitialized = false
    const dialog = document.querySelector<HTMLDialogElement>('#calibration')!
    const useWheel = document.querySelector<HTMLButtonElement>('#use-wheel')!
    const useGamepad = document.querySelector<HTMLButtonElement>('#use-gamepad')!
    let controller: 'wheel' | 'gamepad' | undefined
    const openAssists = document.querySelector<HTMLButtonElement>('#open-assists')!
    const touch = createTouch(button, () => tilt.requestCalibration())
    scene.append(touch.panel)
    const tilt = new TiltPanel(controls.speed, pauseForInterruption, finger => {
        if (finger || tilt.active) {
            controller = undefined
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
        const forceFeedback = controller === 'wheel' && wheel.steeringConfirmed
        if (forceFeedback && !hidInitialized) {
            setupHidPanel(wheel.startProfileObservation)
            hidInitialized = true
        }
        hidPanel.hidden = !forceFeedback
        controls.setWheelForceFeedback(forceFeedback)
        const useTouch = touchEnabled && session.mode.kind === 'drive'
        if (!touchEnabled) tilt.disable()
        touch.setTilt(tilt.active)
        touch.panel.hidden = !useTouch
        element('tilt-steering').classList.toggle('active', tilt.active)
        element('keyboard').classList.toggle('active', !controller && !touchEnabled)
        element('touch-help').hidden = !touchEnabled
        element('touch-options').hidden = !touchEnabled
        element('steering-option').hidden = !!controller
        element('gyro-option').hidden = !!controller
        element('touch-smoothing-option').hidden = steeringSource() !== 'touch'

        document.querySelector('main')!.classList.toggle('touch-mode', useTouch)
        element('wheel').classList.toggle('active', !!controller)
        element('touch').classList.toggle('active', touchEnabled && !tilt.active)
        if (settings.open) describeSettings()
    }
    element('touch-options').onclick = () => {
        pauseForInterruption()
        document.querySelector<HTMLDialogElement>('#touch-settings')!.showModal()
    }
    element('tilt-steering').onclick = () => tilt.requestCalibration()
    element('keyboard').onclick = () => selectController(undefined)
    element('touch').onclick = () => {
        tilt.disable()
        controller = undefined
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
    function selectController(selected: typeof controller) {
        controller = selected
        touchEnabled = false
        updateInput()
        dialog.close()
    }
    useWheel.onclick = () => {
        if (wheel.steeringConfirmed) selectController('wheel')
    }
    useGamepad.onclick = () => {
        if (wheel.connected) selectController('gamepad')
    }
    element('use-keys').onclick = () => selectController(undefined)

    function steeringSource() {
        return controller ?? (!touchEnabled ? 'keyboard' : tilt.active ? 'tilt' : 'touch')
    }

    function sampleInput(): Input | undefined {
        if (dialog.open || controller) {
            wheelSettings.poll(!session.paused && session.mode.kind === 'drive')
            useWheel.disabled = !wheel.steeringConfirmed
            useGamepad.disabled = !wheel.connected
            if (controller && !wheel.connected) {
                stopTorque('Руль отключён')
                controller = undefined
                pauseForInterruption()
                updateInput()
                controls.closeGarage()
                if (!dialog.open) dialog.showModal()
                return
            }
        }

        if (controller) {
            const shift = wheel.takeShift()
            if (shift) button(shift)
        }
        const axes = touchEnabled ? touch.sample() : controller ? wheel.sample() : undefined
        if (axes && tilt.active) axes.steering = tilt.travel
        const source = steeringSource()
        const input: Input = {
            axes,
            steeringSource: source,
            touchSmoothing: source === 'touch' && touchSmoothing.checked ? touch.steeringGesture : undefined,
            steeringAssist: !controller && steeringAssist.checked,
            steeringGyro: !controller && steeringGyro.checked,
            tilt: tilt.active ? tilt.response : undefined,
            autoClutch: autoClutch.checked, autoShift: autoShift.checked,
            diagnostics: controls.diagnostics()
        }
        if (controller === 'wheel') {
            liveForce.poll()
            input.rawAxis = wheel.steering
            input.restriction = ffbRestriction()
            input.liveForce = liveForce.driving
        }
        return input
    }

    const { autoClutch, autoShift, steeringAssist, steeringGyro, touchSmoothing, restoreAssistSettings } = setupAssistSettings()

    function refreshVehicle() {
        restoreAssistSettings()
        updateInput()
    }

    function describe() {
        const controls = { wheel: 'Руль', gamepad: 'Геймпад', tilt: 'Наклоном', touch: 'Пальцем', keyboard: 'Клавиатура' }
        const source = steeringSource()
        element('controls-menu').querySelector('small')!.textContent = controls[source]
        const available = [autoClutch, autoShift]
        if (!controller) available.push(steeringAssist, steeringGyro)
        if (source === 'touch') available.push(touchSmoothing)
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
            touch.showSteering(frame.current.steering, tilt.active ? tilt.target : undefined)
        }
    }

    return {
        clearInput, updateInput, sampleInput, steeringSource, describe, displayTouch, refreshVehicle,
        get autoShift() { return autoShift.checked },
        get autoClutch() { return autoClutch.checked },
        get wheelEnabled() { return controller === 'wheel' },
        get controllerEnabled() { return !!controller },
        get touchEnabled() { return touchEnabled },
        get polling() { return dialog.open || !!controller },
        get steeringConfirmed() { return wheel.steeringConfirmed },
        get simucubeSteering() { return wheel.simucubeSteering },
        interrupt() { tilt.interrupt() }
    }
}
