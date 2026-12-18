import { defaultSetup, type VehicleSetup } from './setup'

const descriptions = {
    open: 'Одинаковый момент на обеих полуосях. Если одно колесо буксует, тяга второго ограничена.',
    lsd: 'Самоблокирующийся дифференциал частично сдерживает разницу скоростей под тягой.',
    locked: 'Колёса вращаются с одинаковой скоростью. В повороте одно или оба будут проскальзывать.'
}
const names = { open: 'Свободный', lsd: 'LSD', locked: 'Заварка' }

export function createGarage() {
    const dialog = document.querySelector<HTMLDialogElement>('#garage')!
    const form = dialog.querySelector('form')!
    const diff = form.elements.namedItem('diff') as RadioNodeList
    const pressure = form.querySelector<HTMLInputElement>('[name=pressure]')!
    const abs = form.querySelector<HTMLInputElement>('[name=abs]')!
    const tc = form.querySelector<HTMLInputElement>('[name=tc]')!
    const info = document.getElementById('diff-info')!
    const value = document.getElementById('pressure-value')!
    const name = document.getElementById('diff-name')!
    const absState = document.getElementById('abs-state')!
    const tcState = document.getElementById('tc-state')!

    function read(): VehicleSetup {
        return { differential: diff.value as VehicleSetup['differential'],
            pressure: pressure.valueAsNumber, abs: abs.checked, tc: tc.checked }
    }

    function describe() {
        info.textContent = descriptions[read().differential]
        value.textContent = pressure.value + ' кПа'
    }

    function fill(setup: VehicleSetup) {
        diff.value = setup.differential
        pressure.valueAsNumber = setup.pressure
        abs.checked = setup.abs
        tc.checked = setup.tc
        describe()
    }

    function open(setup: VehicleSetup) {
        fill(setup)
        dialog.returnValue = ''
        dialog.showModal()
    }

    function display(setup: VehicleSetup) {
        name.textContent = names[setup.differential]
        absState.classList.toggle('armed',setup.abs)
        tcState.classList.toggle('armed',setup.tc)
    }

    function indicate(absActive: boolean, tcActive: boolean) {
        absState.classList.toggle('working',absActive)
        tcState.classList.toggle('working',tcActive)
    }

    form.oninput = describe
    document.getElementById('defaults')!.onclick = () => fill(defaultSetup)
    return { dialog, open, read, display, indicate }
}
