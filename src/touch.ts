import { requestedGear } from './driver'
import { steeringLock } from './coupe'
import './touch.css'

type Control = 'steering' | 'throttle' | 'brake' | 'clutch' | 'handbrake'
const gearCodes = { R: 'KeyR', N: 'KeyN', '1': 'KeyF', '−': 'KeyQ', '+': 'KeyE' }
type Selection = keyof typeof gearCodes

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

function readPosition(control: Control, event: PointerEvent, rect: DOMRect) {
    if (control === 'handbrake') return 1
    if (control === 'steering') {
        const x = (event.clientX - rect.left) / rect.width
        return Math.max(-1, Math.min(1, (.5 - x) / .38))
    }

    const y = (rect.bottom - event.clientY) / rect.height
    return Math.max(0, Math.min(1, (y - .1) / .8))
}

function createControl(control: Control, label: string) {
    const button = createButton(label)
    button.className = control
    let pointer: number | undefined
    let value = 0

    function display(position: number) {
        const percent = Math.round(Math.abs(position) * 100) + '%'
        if (control === 'steering') {
            const angle = Math.round(Math.abs(position) * steeringLock)
            const direction = angle ? position > 0 ? '←' : '→' : '↔'
            button.textContent = `${direction} ${angle}° · ${percent}`
            button.style.setProperty('--position', `${50 - position * 38}%`)
        } else if (control !== 'handbrake') {
            button.textContent = `${label}\n${percent}`
            button.style.setProperty('--level', percent)
        }
    }

    function update(event: PointerEvent) {
        if (event.pointerId !== pointer) return
        value = readPosition(control, event, button.getBoundingClientRect())
        display(value)
    }

    function clear() {
        if (pointer !== undefined && button.hasPointerCapture(pointer)) button.releasePointerCapture(pointer)
        pointer = undefined
        value = 0
        button.classList.remove('held')
        display(0)
    }

    function release(event: PointerEvent) {
        if (event.pointerId === pointer) clear()
    }

    button.onpointerdown = event => {
        if (button.disabled || pointer !== undefined || event.button !== 0) return
        event.preventDefault()
        pointer = event.pointerId
        button.setPointerCapture(pointer)
        button.classList.add('held')
        update(event)
    }
    button.onpointermove = update
    button.onpointerup = release
    button.onpointercancel = release
    button.onlostpointercapture = release
    display(0)
    return { button, clear, display, get value() { return value } }
}

export function createTouch() {
    const panel = createRow('touch-panel')
    const layout = createRow('touch-layout')
    const gears = createRow('touch-gears')
    const pedals = createRow('touch-pedals')
    const steering = createControl('steering', 'Руль')
    const wheel = createRow('touch-wheel')
    const tilt = createButton('Наклоном')
    tilt.id = 'tilt-steering'
    wheel.append(tilt, steering.button)
    const clutch = createControl('clutch', 'Сцепл.')
    const brake = createControl('brake', 'Тормоз')
    const throttle = createControl('throttle', 'Газ')
    const handbrake = createControl('handbrake', 'Ручник')
    let selection: Selection | undefined

    for (const label of ['R', 'N', '1', '−', '+'] as const) {
        const button = createButton(label)
        button.onpointerdown = event => {
            if (event.button === 0) selection = label
        }
        button.onclick = event => {
            if (event.detail === 0) selection = label
        }
        gears.append(button)
    }

    gears.append(handbrake.button)
    pedals.append(clutch.button, brake.button, throttle.button)
    layout.append(wheel, gears, pedals)
    panel.append(layout)
    panel.oncontextmenu = event => event.preventDefault()

    function clear() {
        selection = undefined
        for (const control of [steering, clutch, brake, throttle, handbrake]) control.clear()
    }

    function sample(gear: number) {
        const key = selection
        selection = undefined
        const requested = requestedGear(key && gearCodes[key], gear)

        return { steering: steering.value, throttle: throttle.value, brake: brake.value,
            handbrake: handbrake.value, clutch: clutch.value, requested }
    }

    function setTilt(active: boolean) {
        steering.clear()
        steering.button.disabled = active
        tilt.classList.toggle('active', active)
        tilt.textContent = active ? 'Наклон ⚙' : 'Наклоном'
    }

    return { panel, layout, sample, clear, setTilt, showSteering: steering.display }
}
