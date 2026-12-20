import { createWheelInput } from '../../input/wheel/wheelInput'
import { controls, defaults, removeProfile, saveProfile, type Control, type Binding, type Shift, type ShiftBindings } from '../../input/wheel/wheelProfile'
import '../../input/wheel/wheelInput.css'

const names = { steering: 'Руль', throttle: 'Газ', brake: 'Тормоз', clutch: 'Сцепление' }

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

    function display(sample: { raw?: number, command?: number }) {
        raw = sample.raw
        const command = sample.command
        const text = raw === undefined ? '—' : raw.toFixed(3) + ' → ' + (command?.toFixed(3) ?? 'Ошибка')
        if (reading.textContent !== text) reading.textContent = text
    }

    return { row, populate, display }
}

function describe(pad: Gamepad) {
    const axes = pad.axes.map((v, i) => `A${i} ${v.toFixed(3)}`)
    const pressed = pad.buttons.flatMap((b, i) => b.value ? [`B${i} ${b.value.toFixed(2)}`] : [])
    return `#${pad.index} ${pad.id}\n${axes.join(' · ')}\nКнопок ${pad.buttons.length} · нажаты ${pressed.join(' · ') || '—'}`
}

function createShiftControls(bindings: ShiftBindings, sources: Map<string, string>, disarm: () => void) {
    const panel = element('div', '', 'wheel-axes')
    let listening: Shift | undefined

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
        if (listening) {
            listening = undefined
            show()
        }
    }

    function bind(fresh: string[]) {
        if (listening) {
            if (!fresh.length) return
            if (fresh.length > 1) return show('Нажмите только одну кнопку')
            const other = listening === 'up' ? 'down' : 'up'
            if (fresh[0] === bindings[other]) return show('Кнопка занята. Нажмите другую')
            assign(listening, fresh[0])
        }
    }

    show()
    return { panel, show, bind, clear, get listening() { return !!listening } }
}

export function createWheelSettings(onDevicesChanged: () => void) {
    const input = createWheelInput(() => {
        disarm()
        onDevicesChanged()
    })
    const { profile, sources, buttons } = input
    let generation = input.generation
    const panel = element('div', '', 'wheel-input')
    const devices = element('div', '', 'wheel-devices')
    const status = element('p', '', 'wheel-status')
    const grid = element('div', '', 'wheel-axes')
    const actions = element('div', '', 'wheel-actions')
    const confirm = action('Подтвердить и сохранить', activate)
    confirm.disabled = true
    const shifts = createShiftControls(profile.shifts, buttons, disarm)
    let axes = setup()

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
        input.clear()
        shifts.clear()
    }

    function disarm() {
        input.disarm()
        shifts.clear()
        status.textContent = 'Проверьте значения и подтвердите управление.'
    }

    function poll(driving = false) {
        const visible = !!panel.closest('dialog[open]')
        const result = input.poll(driving, visible)
        if (generation !== input.generation) {
            generation = input.generation
            for (const axis of axes) axis.populate(sources)
            disarm()
            shifts.show()
        }
        if (!visible) return false
        if (!result) {
            devices.textContent = 'Gamepad API недоступен. Проверьте доступ в браузере и защищённое соединение.'
            confirm.disabled = true
            return false
        }

        const { pads, fresh, valid, unique, available, ready } = result
        shifts.bind(fresh)
        axes.forEach((axis, i) => axis.display(input.axes[i]))
        const text = pads.map(describe).join('\n') || 'Устройства не обнаружены. Нажмите кнопку на подключённом устройстве.'
        if (devices.textContent !== text) devices.textContent = text
        const canSave = ready && !shifts.listening
        if (canSave && confirm.disabled && !input.connected) disarm()
        if (confirm.disabled === canSave) confirm.disabled = !canSave
        if (!ready) {
            const reason = !available ? 'Подключите устройство с назначенными кнопками или сбросьте их.'
                : !unique ? 'Назначьте разные оси.' : !valid ? 'Проверьте назначение и крайние положения.'
                : 'Назначьте хотя бы одну ось.'
            if (status.textContent !== reason) status.textContent = reason
        }
        return canSave
    }

    function activate() {
        const before = generation
        if (!poll() || before !== generation) return
        input.confirm()
        status.textContent = 'Управление подтверждено.'
        const assigned = [...controls.map(control => profile[control].source), ...Object.values(profile.shifts)]
        if (assigned.some(source => source.startsWith('temporary:'))) {
            status.textContent += ' Одинаковые устройства. Профиль действует до изменения подключений и не сохраняется.'
            return
        }
        try {
            saveProfile(profile)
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
            removeProfile()
        } catch {
            status.textContent = 'Не удалось удалить сохранённый профиль.'
        }
    }

    actions.append(confirm, action('Сбросить профиль', reset))
    panel.append(element('p', 'Gamepad API · Только чтение. Выключите усилие на базе.'), devices,
        element('p', 'Назначьте оси. Удерживая каждое положение, нажмите соответствующую кнопку. Показаны исходное значение и команда. Поворот влево положительный.'),
        grid, shifts.panel, actions, status)
    return { panel, input, poll, clear }
}
