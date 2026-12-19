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
    description.textContent = 'Машиной управляют клавиши. Для отдачи на базе откройте «Реальный FFB». Угол руля может отличаться от игрового.'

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
            : held ? 'G нажата. Для остановки отпустите G или нажмите Esc.'
            : 'Удерживайте G при запуске и в заезде. Отпустите G или нажмите Esc для остановки.'
    }

    function setAvailable(available: boolean) {
        mode.disabled = !available
        mode.checked = false
        held = false
        refresh()
    }

    function restriction() {
        if (mode.disabled || !mode.checked) return 'Нужен режим «Клавиатура → руль»'
        if (!held) return 'Удерживайте G'
    }

    function simulationRestriction() {
        return base.checked ? restriction() : 'Виртуальная база отключена'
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
    return { panel, setAvailable, hold, clearPermission, restriction, simulationRestriction, get selected() { return mode.checked } }
}
