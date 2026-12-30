import { readJson, readText, trySaveJson, trySaveText } from '../../storage/preferences'
import './touch.css'

type Control = 'steering' | 'throttle' | 'brake' | 'clutch' | 'handbrake'
const gearCodes = { R: 'KeyR', N: 'KeyN', '1': 'KeyF', '−': 'KeyQ', '+': 'KeyE' }

function createRow(name: string) {
    const row = document.createElement('div')
    row.className = name
    return row
}

function createButton(label: string) {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = label
    return button
}

const hintKey = 'car-simulator.steered'
const settingsKey = 'car-simulator.touch-buttons'

function extraButtons() {
    const options = document.querySelectorAll<HTMLInputElement>('#touch-settings input')
    const enabled = new Set<string>()
    const saved = readJson(settingsKey)
    for (const option of options) option.checked = Array.isArray(saved) && saved.includes(option.name)

    function read() {
        enabled.clear()
        for (const option of options) {
            if (option.checked) enabled.add(option.name)
        }
    }

    function save() {
        read()
        trySaveJson(settingsKey, [...enabled])
    }

    read()
    for (const option of options) option.onchange = save
    document.getElementById('touch-defaults')!.onclick = () => {
        for (const option of options) option.checked = false
        save()
    }
    return enabled
}

function createControl(control: Control, label: string) {
    const button = createButton(label)
    button.className = control
    let pointer: number | undefined
    let released = false
    let value = 0
    let origin = 0
    let range = 1

    function update(event: PointerEvent) {
        if (event.pointerId !== pointer) return
        if (control === 'steering') {
            value = (origin - event.clientX) / range
        } else if (control === 'handbrake') {
            value = 1
        } else {
            const rect = button.getBoundingClientRect()
            const height = (rect.bottom - event.clientY) / rect.height
            value = Math.max(0, Math.min(1, (height - .1) / .8))
            button.style.setProperty('--level', Math.round(value * 100) + '%')
        }
    }

    function clear() {
        if (pointer !== undefined && button.hasPointerCapture(pointer)) button.releasePointerCapture(pointer)
        pointer = undefined
        released = false
        value = 0
        button.classList.remove('held')
        button.style.removeProperty('--level')
    }

    function release(event: PointerEvent) {
        if (event.pointerId !== pointer) return
        clear()
        released = event.type === 'pointerup'
    }

    button.onpointerdown = event => {
        if (button.disabled || pointer !== undefined || event.button !== 0) return
        event.preventDefault()
        pointer = event.pointerId
        button.setPointerCapture(pointer)
        button.classList.add('held')
        if (control === 'steering') {
            const rect = button.getBoundingClientRect()
            origin = event.clientX
            range = Math.min(86, rect.width * .34)
            button.style.setProperty('--origin', Math.max(range + 12, origin - rect.left) + 'px')
            button.style.setProperty('--elevation', rect.bottom - event.clientY + 42 + 'px')
            button.style.setProperty('--range', range + 'px')
        }
        update(event)
    }
    button.onpointermove = update
    button.onpointerup = release
    button.onpointercancel = release
    button.onlostpointercapture = release
    return {
        button, clear,
        get value() { return value },
        get gesture(): 'drag' | 'release' | undefined {
            if (pointer !== undefined) return 'drag'
            if (released) return 'release'
        }
    }
}

export function createTouch(press: (code: string) => void, requestCalibration: () => void) {
    const panel = createRow('touch-panel')
    const direction = createRow('touch-direction')
    const left = createRow('touch-left')
    const right = createRow('touch-right')
    const steering = createControl('steering', '')
    const clutch = createControl('clutch', 'Сцепл.')
    const brake = createControl('brake', 'Тормоз')
    const throttle = createControl('throttle', 'Газ')
    const handbrake = createControl('handbrake', 'Ручник')
    const center = createButton('⊙ Центр')
    center.onclick = requestCalibration
    const starter = createButton('Стартер')
    starter.onclick = () => press('KeyI')
    const extra = extraButtons()
    const hint = createRow('steering-hint')
    hint.textContent = '← Ведите пальцем →'
    hint.hidden = !!readText(hintKey)
    const meter = createRow('steering-meter')
    const command = createRow('command')
    const actual = createRow('actual')
    meter.append(command, actual)
    steering.button.append(hint)

    function gearButton(label: keyof typeof gearCodes) {
        const button = createButton(label)
        button.onpointerdown = event => {
            if (!button.disabled && event.button === 0) press(gearCodes[label])
        }
        button.onclick = event => {
            if (!button.disabled && event.detail === 0) press(gearCodes[label])
        }
        return button
    }

    const up = gearButton('+')
    const down = gearButton('−')
    up.className = 'upshift'
    down.className = 'downshift'
    const reverse = gearButton('R')
    const forward = gearButton('1')
    direction.append(reverse, gearButton('N'), forward)
    const actions = createRow('touch-actions')
    actions.append(center, starter, direction)
    panel.append(steering.button, actions, left, right)
    panel.oncontextmenu = event => event.preventDefault()

    function clear() {
        for (const control of [steering, clutch, brake, throttle, handbrake]) control.clear()
    }

    function sample() {
        return { steering: Math.max(-1, Math.min(1, steering.value)), throttle: throttle.value, brake: brake.value,
            handbrake: handbrake.value, clutch: clutch.value }
    }

    function setTilt(active: boolean) {
        clear()
        panel.classList.toggle('tilting', active)
        steering.button.hidden = active
        center.hidden = !active
        if (active) {
            panel.append(meter)
            left.append(handbrake.button, up, clutch.button, brake.button)
            right.append(down, throttle.button)
        } else {
            steering.button.append(meter)
            right.append(handbrake.button, down, up, clutch.button, brake.button, throttle.button)
        }
    }

    function updateButtons(autoShift: boolean,
        autoClutch: boolean,
        selector: { visible: boolean, reverse: boolean, forward: boolean },
        stalled: boolean) {

        clutch.button.hidden = autoClutch && !extra.has('clutch')
        up.hidden = down.hidden = autoShift && !extra.has('shift')
        direction.hidden = !selector.visible && !extra.has('direction')
        reverse.disabled = !selector.reverse
        forward.disabled = !selector.forward
        const label = autoShift ? 'D' : '1'
        if (forward.textContent !== label) forward.textContent = label
        starter.hidden = stalled || !extra.has('starter')
    }

    function showSteering(result: number, tilt: number | undefined) {
        if (!hint.hidden && Math.abs(steering.value) > .06) {
            hint.hidden = true
            trySaveText(hintKey, '1')
        }
        if (tilt === undefined && !steering.button.classList.contains('held')) return

        const request = tilt ?? steering.value
        command.hidden = Math.abs(request) <= 1 && Math.abs(request - result) < .025
        meter.style.setProperty('--extent', Math.abs(result) * 50 + '%')
        command.classList.toggle('beyond', Math.abs(request) > 1)
        meter.style.setProperty('--request', String(-request))
        meter.style.setProperty('--result', String(-result))
    }

    setTilt(false)
    return {
        panel, sample, clear, setTilt, updateButtons, showSteering,
        get steeringGesture() { return steering.gesture }
    }
}
