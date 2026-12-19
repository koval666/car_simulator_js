export function createKeyboardDemo(stop: (reason: string) => void) {
    const panel = document.createElement('fieldset')
    panel.className = 'keyboard-demo'
    const mode = document.createElement('input')
    mode.type = 'checkbox'
    mode.id = 'keyboard-ffb'
    mode.disabled = true
    const selection = document.createElement('label')
    selection.append(mode, 'Клавиатура → руль')
    const description = document.createElement('div')
    description.textContent = 'Для реальной отдачи нажмите «Включить с клавиатурой» в панели ниже. Рулите A/D без удержания G. Для остановки нажмите Esc. Угол обода может отличаться от игрового.'

    const connection = document.createElement('label')
    const base = document.createElement('input')
    base.type = 'checkbox'
    base.id = 'virtual-base'
    base.checked = true
    connection.append(base, 'Виртуальная база доступна')
    const hint = document.createElement('div')
    panel.append(selection, description, connection, hint)

    const stopButton = document.querySelector<HTMLButtonElement>('#stop-ffb')!
    let held = false

    function refresh() {
        description.hidden = connection.hidden = stopButton.hidden = !mode.checked
        if (!mode.checked && stopButton.parentElement !== document.body) document.body.append(stopButton)
        hint.textContent = mode.disabled ? 'Нужен свободный заезд с клавиатурой.'
            : !mode.checked ? ''
            : held ? 'G нажата. Отпустите G для остановки.'
            : 'Для виртуальной имитации удерживайте G.'
    }

    function setAvailable(available: boolean) {
        mode.disabled = !available
        mode.checked = false
        held = false
        refresh()
    }

    function simulationRestriction() {
        if (mode.disabled || !mode.checked) return 'Нужен режим «Клавиатура → руль»'
        if (!base.checked) return 'Виртуальная база отключена'
        if (!held) return 'Удерживайте G'
    }

    function hold() {
        if (!mode.checked || mode.disabled) return
        held = true
        refresh()
    }

    function clearPermission() {
        if (!held) return
        held = false
        refresh()
    }

    mode.onchange = () => {
        stop('Смена режима управления')
        refresh()
    }
    base.onchange = () => {
        if (!base.checked) stop('Виртуальная база отключена')
        refresh()
    }
    stopButton.onclick = () => stop('Остановлено вручную')
    window.addEventListener('keydown', event => {
        if (event.code === 'Escape' && !event.repeat && mode.checked) stop('Остановлено по Esc')
    }, true)
    window.addEventListener('keyup', event => {
        if (event.code === 'KeyG' && held) stop('Отпущена G')
    }, true)

    const dialogs = new MutationObserver(() => {
        if (!mode.checked) return
        const dialog = document.querySelector('dialog[open]')
        if (dialog) stop('Открыто меню')
        if (dialog) dialog.prepend(stopButton)
        else document.body.append(stopButton)
    })
    for (const dialog of document.querySelectorAll('dialog')) {
        dialogs.observe(dialog, { attributes: true, attributeFilter: ['open'] })
    }

    refresh()
    return { panel, setAvailable, hold, clearPermission, simulationRestriction, get selected() { return mode.checked } }
}
