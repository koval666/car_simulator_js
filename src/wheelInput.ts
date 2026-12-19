import { gamepadIdentity, readGamepads } from './gamepad'
import { steeringLock } from './coupe'
import './wheelInput.css'

const profileKey = 'car-simulator.axes.v1'
const names = { steering: 'Руль', throttle: 'Газ', brake: 'Тормоз', clutch: 'Сцепление' }
type Control = keyof typeof names

function defaults() {
    return { source: '', start: -1, center: 0, end: 1, inverted: false, dead: 2, range: steeringLock * 2 }
}

type Binding = ReturnType<typeof defaults>
type Profile = Record<Control, Binding> & { shifts: ShiftBindings }

export type ProfileObservation = {
    isSteeringDevice(pad: Gamepad): boolean
    compare(): {
        activeUnchanged: boolean
        savedUnchanged: boolean | null
        savedMatchesActive: boolean | null
    }
}

function loadProfile(): Partial<Profile> {
    try {
        const profile = JSON.parse(localStorage.getItem(profileKey) ?? '{}')
        for (const control of Object.keys(names)) {
            const entry = profile[control]
            for (const [key, value] of Object.entries(defaults())) {
                if (typeof entry[key] !== typeof value) return {}
            }
        }
        const shifts = profile.shifts
        if (typeof shifts?.up !== 'string' || typeof shifts.down !== 'string' || shifts.up === shifts.down) {
            delete profile.shifts
        }
        return profile
    } catch {
        return {}
    }
}

function steeringFraction(raw: number, axis: Binding) {
    const { start, center, end, inverted, range } = axis
    const direction = Math.sign(end - start)
    const left = (center - start) * direction
    const right = (end - center) * direction
    if (!(left > .001 && right > .001 && range >= 90 && range <= 2520)) return
    const delta = (center - raw) * direction
    return (inverted ? -delta : delta) / (delta > 0 ? left : right)
}

function calibrated(raw: number, axis: Binding, steering: boolean) {
    const { start, end, inverted, dead, range } = axis
    if (!(Math.abs(end - start) > .001 && dead >= 0 && dead <= 50)) return

    const zone = dead / 100
    const limit = (v: number) => Math.max(0, Math.min(1, (v - zone) / (1 - zone)))
    if (!steering) {
        const travel = (raw - start) / (end - start)
        return limit(inverted ? 1 - travel : travel)
    }

    const fraction = steeringFraction(raw, axis)
    if (fraction === undefined) return
    const angle = limit(Math.abs(fraction)) * range / 2
    return Math.sign(fraction) * Math.min(1, angle / steeringLock)
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = '') {
    const node = document.createElement(tag)
    node.textContent = text
    node.className = className
    return node
}

function action(label: string, run: () => void) {
    const button = element('button', label)
    button.type = 'button'
    button.onclick = run
    return button
}

function createAxis(control: Control, axis: Binding, disarm: () => void, assign: (source: string) => void) {
    const steering = control === 'steering'
    const row = element('div', '', 'wheel-axis')
    const reading = element('span')
    const select = element('select')
    const points = element('div', '', 'wheel-points')
    let raw: number | undefined
    let value = 0

    function setting(label: string, key: 'dead' | 'range', min: number, max: number) {
        const field = element('label', label + ' ')
        const input = element('input')
        input.type = 'number'
        input.min = String(min)
        input.max = String(max)
        input.valueAsNumber = axis[key]
        input.oninput = () => {
            axis[key] = input.valueAsNumber
            disarm()
        }
        field.append(input)
        return field
    }

    const invert = element('label', 'Инверсия ')
    const check = element('input')
    check.type = 'checkbox'
    check.checked = axis.inverted
    check.onchange = () => {
        axis.inverted = check.checked
        disarm()
    }
    invert.append(check)
    row.append(element('strong', names[control]), reading, select, points, setting('Зона, %', 'dead', 0, 50), invert)
    if (steering) row.append(setting('Полный ход, °', 'range', 90, 2520))

    function showPoints() {
        points.replaceChildren()
        for (const key of ['start', 'center', 'end'] as const) {
            if (!steering && key === 'center') continue
            const label = steering ? { start: 'Влево', center: 'Центр', end: 'Вправо' }[key]
                : key === 'start' ? 'Отпущена' : 'До упора'
            points.append(action(label + '\n' + axis[key].toFixed(3), () => {
                if (raw === undefined) return
                axis[key] = raw
                showPoints()
                disarm()
            }))
        }
    }

    showPoints()
    select.onchange = () => assign(select.value)

    function populate(sources: Map<string, string>) {
        select.replaceChildren(new Option('Не назначено', ''))
        for (const [key, label] of sources) select.add(new Option(label, key))
        if (axis.source && !sources.has(axis.source)) select.add(new Option('Нет назначенной оси', axis.source))
        select.value = axis.source
    }

    function read(values: Map<string, number>, visible: boolean) {
        raw = values.get(axis.source)
        const command = raw === undefined ? undefined : calibrated(raw, axis, steering)
        value = command ?? 0
        if (visible) {
            const text = raw === undefined ? '—' : raw.toFixed(3) + ' → ' + (command?.toFixed(3) ?? 'Ошибка')
            if (reading.textContent !== text) reading.textContent = text
        }
        return !axis.source || command !== undefined
    }

    return { row, populate, read, get value() { return value } }
}

function describe(pad: Gamepad) {
    const axes = pad.axes.map((v, i) => `A${i} ${v.toFixed(3)}`)
    const pressed = pad.buttons.flatMap((b, i) => b.value ? [`B${i} ${b.value.toFixed(2)}`] : [])
    return `#${pad.index} ${pad.id}\n${axes.join(' · ')}\nКнопок ${pad.buttons.length} · нажаты ${pressed.join(' · ') || '—'}`
}

type Shift = 'up' | 'down'
type ShiftBindings = Record<Shift, string>

function createShiftControls(bindings: ShiftBindings, sources: Map<string, string>, disarm: () => void) {
    const panel = element('div', '', 'wheel-axes')
    let listening: Shift | undefined
    let previous: Set<string> | undefined
    let pending: Shift | undefined

    function assign(direction: Shift, source: string) {
        bindings[direction] = source
        listening = undefined
        disarm()
        show()
    }

    function createRow(direction: Shift, prompt: string) {
        const row = element('div', '', 'wheel-axis')
        const title = direction === 'up' ? 'Передача выше' : 'Передача ниже'
        const source = bindings[direction]
        const label = source ? sources.get(source) ?? `${source.split(':').pop()} · нет устройства` : 'Не назначено'
        const waiting = direction === listening
        const buttons = element('div', '', 'wheel-points')
        const listen = action(waiting ? 'Отмена' : source ? 'Изменить' : 'Назначить', () => {
            listening = waiting ? undefined : direction
            show()
        })
        const reset = action('Сбросить', () => assign(direction, ''))
        reset.disabled = !source
        buttons.append(listen, reset)
        row.append(element('strong', title), element('p', waiting ? prompt : label, 'wheel-devices'), buttons)
        return row
    }

    function show(prompt = 'Нажмите кнопку или лепесток') {
        panel.replaceChildren(createRow('up', prompt), createRow('down', prompt))
    }

    function clear() {
        previous = undefined
        pending = undefined
        if (listening) {
            listening = undefined
            show()
        }
    }

    function read(pressed: Set<string>, driving: boolean) {
        const last = previous
        previous = pressed
        if (!driving) pending = undefined
        if (!last) return

        if (listening) {
            const fresh = [...pressed].filter(source => !last.has(source))
            if (!fresh.length) return
            if (fresh.length > 1) return show('Нажмите только одну кнопку')
            const other = listening === 'up' ? 'down' : 'up'
            if (fresh[0] === bindings[other]) return show('Кнопка занята. Нажмите другую')
            assign(listening, fresh[0])
        } else if (driving) {
            const up = pressed.has(bindings.up) && !last.has(bindings.up)
            const down = pressed.has(bindings.down) && !last.has(bindings.down)
            if (up !== down) pending = up ? 'up' : 'down'
        }
    }

    function consume() {
        const shift = pending
        pending = undefined
        if (shift) return shift === 'up' ? 'KeyE' : 'KeyQ'
    }

    show()
    return { panel, show, read, clear, consume, get listening() { return !!listening } }
}

export function createWheelInput(onDevicesChanged: () => void) {
    const panel = element('div', '', 'wheel-input')
    const devices = element('div', '', 'wheel-devices')
    const status = element('p', '', 'wheel-status')
    const grid = element('div', '', 'wheel-axes')
    const actions = element('div', '', 'wheel-actions')
    const confirm = action('Подтвердить и сохранить', activate)
    confirm.disabled = true
    const sources = new Map<string, string>()
    const values = new Map<string, number>()
    const buttons = new Map<string, string>()
    const keys = new Map<number, { axes: string[], buttons: string[] }>()
    let devicesChanged = true
    let signature = ''
    let connected = false
    let hasSample = false
    let generation = 0

    const saved = loadProfile()
    const profile: Profile = {
        steering: saved.steering ?? defaults(),
        throttle: saved.throttle ?? defaults(),
        brake: saved.brake ?? defaults(),
        clutch: saved.clutch ?? defaults(),
        shifts: saved.shifts ?? { up: '', down: '' }
    }
    const shifts = createShiftControls(profile.shifts, buttons, disarm)
    const controls = Object.keys(names) as Control[]
    let axes = setup()

    function profileSignature(value: Partial<Profile>) {
        if (!value.steering) return null
        const fields = Object.keys(defaults()) as (keyof Binding)[]
        return JSON.stringify([
            ...controls.map(control => fields.map(key => value[control]![key])),
            value.shifts?.up ?? '', value.shifts?.down ?? '',
        ])
    }

    function startProfileObservation(): ProfileObservation {
        const source = profile.steering.source
        const active = profileSignature(profile)
        const stored = profileSignature(loadProfile())

        return {
            isSteeringDevice(pad: Gamepad) {
                const id = gamepadIdentity(pad)
                return pad.axes.some((_, i) => source === `${id}:${i}`)
            },
            compare() {
                const current = profileSignature(profile)
                const savedNow = profileSignature(loadProfile())
                return {
                    activeUnchanged: current === active,
                    savedUnchanged: stored === null || savedNow === null ? null : stored === savedNow,
                    savedMatchesActive: savedNow === null ? null : savedNow === current,
                }
            },
        }
    }

    function setup() {
        const rows = controls.map(control => createAxis(control, profile[control], disarm, source => {
            disarm()
            profile[control] = { ...defaults(), source }
            axes = setup()
        }))
        grid.replaceChildren(...rows.map(axis => axis.row))
        for (const axis of rows) axis.populate(sources)
        return rows
    }

    function clear() {
        hasSample = false
        shifts.clear()
    }

    function disarm() {
        clear()
        connected = false
        status.textContent = 'Проверьте значения и подтвердите управление.'
    }

    function onDeviceChange() {
        devicesChanged = true
        disarm()
        onDevicesChanged()
    }

    let simucubeAxis: string | undefined

    function simucubeSource(pads: Gamepad[]) {
        const bases = pads.filter(pad => /16d0.*0d60/i.test(pad.id))
        if (bases.length === 1) return bases[0]
    }

    function readWheelPosition() {
        if (!connected || !simucubeAxis || profile.steering.source !== simucubeAxis) return
        const pad = simucubeSource(readGamepads() ?? [])
        if (!pad || gamepadIdentity(pad) + ':0' !== simucubeAxis) return
        const raw = pad.axes[0]
        if (!Number.isFinite(raw)) return
        const fraction = steeringFraction(raw, profile.steering)
        if (fraction === undefined || !Number.isFinite(fraction)) return
        const halfRangeDeg = profile.steering.range / 2
        return { actualDeg: fraction * halfRangeDeg, halfRangeDeg }
    }

    function updateSources(pads: Gamepad[]) {
        const base = simucubeSource(pads)
        simucubeAxis = base ? gamepadIdentity(base) + ':0' : undefined
        sources.clear()
        keys.clear()
        buttons.clear()
        generation++
        const ids = pads.map(gamepadIdentity)
        for (const pad of pads) {
            const id = gamepadIdentity(pad)
            const duplicate = ids.indexOf(id) !== ids.lastIndexOf(id)
            const device = duplicate ? `temporary:${generation}:${pad.index}` : id
            const axisKeys = pad.axes.map((_, i) => {
                const key = `${device}:${i}`
                sources.set(key, `#${pad.index} · A${i} · ${pad.id}`)
                return key
            })
            const buttonKeys = pad.buttons.map((_, i) => {
                const key = `${device}:B${i}`
                buttons.set(key, `#${pad.index} · B${i} · ${pad.id}`)
                return key
            })
            keys.set(pad.index, { axes: axisKeys, buttons: buttonKeys })
        }
        for (const axis of axes) axis.populate(sources)
        shifts.show()
        devicesChanged = false
        disarm()
    }

    function poll(driving = false) {
        const pads = readGamepads()
        if (!pads) {
            const message = 'Gamepad API недоступен. Проверьте доступ в браузере и защищённое соединение.'
            if (!devicesChanged) onDeviceChange()
            if (devices.textContent !== message) devices.textContent = message
            confirm.disabled = true
            return
        }

        const next = pads.map(pad => pad.index + gamepadIdentity(pad)).join('|')
        if (devicesChanged || signature !== next) {
            signature = next
            updateSources(pads)
        }

        const visible = !!panel.closest('dialog[open]')
        if (!visible && !connected) return
        if (visible) {
            const text = pads.map(describe).join('\n') || 'Устройства не обнаружены. Нажмите кнопку на подключённом устройстве.'
            if (devices.textContent !== text) devices.textContent = text
        }

        values.clear()
        const pressed = new Set<string>()
        for (const pad of pads) {
            const { axes: axisKeys, buttons: buttonKeys } = keys.get(pad.index)!
            pad.buttons.forEach((button, i) => {
                if (button.pressed) pressed.add(buttonKeys[i])
            })
            pad.axes.forEach((v, i) => {
                if (Number.isFinite(v)) values.set(axisKeys[i], v)
            })
        }

        shifts.read(pressed, driving && connected && !visible)
        const assigned = controls.map(control => profile[control].source).filter(Boolean)
        const unique = assigned.length === new Set(assigned).size
        const valid = axes.map(axis => axis.read(values, visible)).every(Boolean)
        const available = Object.values(profile.shifts).every(source => !source || buttons.has(source))
        const ready = valid && unique && available && assigned.length > 0
        const canSave = ready && !shifts.listening
        if ((!ready && connected) || (canSave && confirm.disabled && !connected)) disarm()
        if (confirm.disabled === canSave) confirm.disabled = !canSave
        if (visible && !ready) {
            const reason = !available ? 'Подключите устройство с назначенными кнопками или сбросьте их.'
                : !unique ? 'Назначьте разные оси.' : !valid ? 'Проверьте назначение и крайние положения.'
                : 'Назначьте хотя бы одну ось.'
            if (status.textContent !== reason) status.textContent = reason
        }
        hasSample = connected
    }

    function activate() {
        const before = generation
        poll()
        if (before !== generation || confirm.disabled || !panel.closest('dialog[open]')) return
        connected = true
        status.textContent = 'Управление подтверждено.'
        const assigned = [...controls.map(control => profile[control].source), ...Object.values(profile.shifts)]
        if (assigned.some(source => source.startsWith('temporary:'))) {
            status.textContent += ' Одинаковые устройства. Профиль действует до изменения подключений и не сохраняется.'
            return
        }
        try {
            localStorage.setItem(profileKey, JSON.stringify(profile))
            status.textContent += ' Профиль сохранён.'
        } catch {
            status.textContent += ' Локальное сохранение недоступно.'
        }
    }

    function reset() {
        disarm()
        for (const control of controls) profile[control] = defaults()
        profile.shifts.up = profile.shifts.down = ''
        shifts.show()
        axes = setup()
        try {
            localStorage.removeItem(profileKey)
        } catch {
            status.textContent = 'Не удалось удалить сохранённый профиль.'
        }
    }

    function sample() {
        const [steering, throttle, brake, clutch] = axes.map(axis => hasSample ? axis.value : 0)
        return { steering, throttle, brake, clutch, handbrake: 0 }
    }

    window.addEventListener('gamepadconnected', onDeviceChange)
    window.addEventListener('gamepaddisconnected', onDeviceChange)
    actions.append(confirm, action('Сбросить профиль', reset))
    panel.append(element('p', 'Gamepad API · Только чтение. Выключите усилие на базе.'), devices,
        element('p', 'Назначьте оси. Удерживая каждое положение, нажмите соответствующую кнопку. Показаны исходное значение и команда. Поворот влево положительный.'),
        grid, shifts.panel, actions, status)
    return {
        panel, poll, sample, clear, readWheelPosition, startProfileObservation, takeShift: shifts.consume,
        get connected() { return connected },
        get steering() { return hasSample && profile.steering.source ? axes[0].value : null },
        get steeringConfirmed() { return connected && !!profile.steering.source },
        get simucubeSteering() { return connected && !!simucubeAxis && profile.steering.source === simucubeAxis },
    }
}
