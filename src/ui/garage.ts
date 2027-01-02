import { isPaintId, paints, type PaintId } from '../profile'
import { driverProfile, saveDriver } from '../storage/driver'
import { isKart } from '../vehicle/catalog'
import { customGrip, defaultSetup, kartAdjustments, minimumColdPressure, type KartSetup, type VehicleSetup } from '../vehicle/setup'
import { vehicleProfile } from '../vehicle/coupe'
import { kPaPerPsi } from '../vehicle/profile'

const descriptions = {
    open: 'Одинаковый момент на обеих полуосях. Если одно колесо буксует, тяга второго ограничена.',
    torsen: 'Передаёт больше момента колесу с лучшим зацепом. При вывешивании одного колеса тяга резко падает.',
    lsd: 'Фрикционы сдерживают разницу скоростей колёс одной оси.',
    locked: 'Колёса вращаются с одинаковой скоростью. В повороте одно или оба будут проскальзывать.'
}
const names = { open: 'Свободный', torsen: 'Torsen', lsd: 'LSD', locked: 'Заварка' }

type Page = 'diff' | 'tires' | 'electronics' | 'paint' | 'balance' | 'grip'

function createPaintOption(id: PaintId, select: (id: PaintId) => void) {
    const label = document.createElement('label')
    const input = document.createElement('input')
    input.type = 'radio'
    input.name = 'paint'
    input.value = id
    input.onchange = () => select(id)
    label.style.setProperty('--paint', '#' + paints[id].hex.toString(16).padStart(6, '0'))
    label.append(input, paints[id].name)
    return label
}

export function createGarage(preview: (page: Page) => void,
    previewPaint: (color: PaintId) => void) {

    const dialog = document.querySelector<HTMLDialogElement>('#garage')!
    const form = dialog.querySelector('form')!
    const diff = form.elements.namedItem('diff') as RadioNodeList
    const options = document.getElementById('paint-options')!
    for (const id of Object.keys(paints).filter(isPaintId)) {
        options.append(createPaintOption(id, previewPaint))
    }
    const paint = form.elements.namedItem('paint') as RadioNodeList

    dialog.addEventListener('close', () => {
        if (dialog.returnValue === 'apply' && isPaintId(paint.value)) {
            saveDriver({ ...driverProfile, color: paint.value })
        } else {
            previewPaint(driverProfile.color)
        }
    })

    function range(name: string, unit: string, scale = 1) {
        const input = form.elements.namedItem(name) as HTMLInputElement
        const output = document.getElementById(name + '-value')!
        const { min, max } = input
        let original: number | undefined
        input.oninput = () => { original = undefined }
        return {
            restoreLimits() {
                input.min = min
                input.max = max
            },
            get value() { return original ?? input.valueAsNumber * scale },
            set value(value: number) {
                original = value
                value /= scale
                const step = Number(input.step) || 1
                if (value < Number(input.min)) input.min = String(Math.max(0, Math.floor(value / step) * step))
                if (value > Number(input.max)) input.max = String(Math.ceil(value / step) * step)
                input.valueAsNumber = value
            },
            display() { output.textContent = Number((this.value / scale).toFixed(1)) + unit }
        }
    }

    const pressureInput = form.elements.namedItem('pressure') as HTMLInputElement
    const pressureHint = pressureInput.closest('label')!.querySelector('small')!
    const defaultHint = pressureHint.textContent
    const tireInfo = form.querySelector('#garage-tires p')!
    const defaultTireInfo = tireInfo.textContent
    const pressure = range('pressure', ' кПа')
    const axlePressures = document.getElementById('axle-pressures')!
    const frontPsi = range('frontPsi', ' psi', kPaPerPsi)
    const rearPsi = range('rearPsi', ' psi', kPaPerPsi)
    const preload = range('preload', ' Н·м')
    const drive = range('drive', '%')
    const coast = range('coast', '%')
    const strength = range('strength', '%')
    const kartKeys = Object.keys(kartAdjustments) as (keyof KartSetup)[]
    const kartControls = kartKeys.map(key => {
        const { min, max, step, unit, scale } = kartAdjustments[key]
        const input = form.elements.namedItem(key) as HTMLInputElement
        input.min = String(min)
        input.max = String(max)
        input.step = String(step)
        return { key, control: range(key, unit, scale) }
    })
    const controls = [pressure, frontPsi, rearPsi, preload, drive, coast, strength, ...kartControls.map(item => item.control)]
    const gripRecord = document.getElementById('grip-record')!
    const gripTab = form.querySelector('[data-page=grip]')!
    const lsdSettings = document.getElementById('lsd-settings')!
    const tcSettings = document.getElementById('tc-settings')!
    const abs = form.querySelector<HTMLInputElement>('[name=abs]')!
    const tc = form.querySelector<HTMLInputElement>('[name=tc]')!
    const info = document.getElementById('diff-info')!
    const name = document.getElementById('diff-name')!
    const absState = document.getElementById('abs-state')!
    const tcState = document.getElementById('tc-state')!
    const torsen = form.querySelector<HTMLInputElement>('[name=diff][value=torsen]')!

    function createAssistConfigurator(input: HTMLInputElement) {
        const hint = input.closest('label')!.querySelector('small')!
        const description = hint.textContent
        return (available: boolean) => {
            input.disabled = !available
            hint.textContent = available ? description : 'В этой комплектации отсутствует.'
        }
    }

    const configureAbs = createAssistConfigurator(abs)
    const configureTc = createAssistConfigurator(tc)

    function configureVehicle() {
        const { front, rear, brakes, transmission } = vehicleProfile
        for (const control of controls) control.restoreLimits()
        const lower = Math.min(Number(pressureInput.min), 5 * Math.floor(defaultSetup.pressure / 5) - 30)
        pressureInput.min = String(Math.max(lower, minimumColdPressure))
        pressureInput.max = String(Math.max(Number(pressureInput.max), 5 * Math.ceil(defaultSetup.pressure / 5)))
        pressureHint.textContent = front.tire.coldPressure === rear.tire.coldPressure ? defaultHint
            : 'Давление передних шин. Заднее меняется на ту же величину относительно заводской настройки.'
        const independent = defaultSetup.rearPressure !== undefined
        pressureInput.closest('label')!.hidden = independent
        axlePressures.hidden = !independent
        if (independent) {
            tireInfo.textContent = 'Ползунки задают холодное давление. Оптимум по давлению при прогреве — 20 psi. «По умолчанию» вернёт 16/7 psi и зацеп 120/100%.'
        } else if (front.tire.compound && rear.tire.compound) {
            const ideal = [front.tire.compound.idealPressure, rear.tire.compound.idealPressure].map(Math.round)
            tireInfo.textContent = `Оптимальное давление прогретых шин спереди и сзади — ${ideal.join(' / ')} кПа.`
        } else {
            tireInfo.textContent = defaultTireInfo
        }

        torsen.disabled = transmission.torsenBiasRatio === 1
        torsen.closest('label')!.title = torsen.disabled ? 'В профиле нет характеристики Torsen' : ''
        configureAbs(!!brakes.abs)
        configureTc(!!brakes.tc)
    }

    const warning = document.getElementById('setup-warning')!
    const apply = document.getElementById('apply-setup')!
    let describeAction: () => void

    function readKart() {
        if (!defaultSetup.kart) return
        const kart = { ...defaultSetup.kart }
        for (const { key, control } of kartControls) kart[key] = control.value
        return kart
    }

    function read(): VehicleSetup {
        const pressures = defaultSetup.rearPressure === undefined
            ? { pressure: pressure.value }
            : { pressure: frontPsi.value, rearPressure: rearPsi.value }
        if (defaultSetup.kart) return { ...defaultSetup, ...pressures, kart: readKart() }
        return { differential: diff.value as VehicleSetup['differential'],
            lsdPreload: preload.value, lsdDrive: drive.value / 100, lsdCoast: coast.value / 100,
            ...pressures, abs: abs.checked, tc: tc.checked, tcStrength: strength.value / 100 }
    }

    function showCamber(axis: 'front' | 'rear', adjustment: number) {
        const { linkage, kinematics } = vehicleProfile[axis]
        const output = document.getElementById(axis + '-camber-angles')!
        const angles = kinematics?.camberOffset?.map(offset =>
            ((linkage!.staticCamber + offset + adjustment) * 180 / Math.PI).toFixed(1).replace('.', ',') + '°')
        output.textContent = angles ? 'Слева ' + angles[0] + ' · справа ' + angles[1] : ''
    }

    function describe() {
        const kart = readKart()
        if (kart) {
            showCamber('front', kart.frontCamber)
            showCamber('rear', kart.rearCamber)
            const modified = customGrip(kart)
            gripTab.classList.toggle('modified', modified)
            gripRecord.classList.toggle('experimental', modified)
            gripRecord.textContent = modified ? 'Личный рекорд с изменённым зацепом сохраняется отдельно.'
                : 'Действует обычный зачёт личных рекордов.'
        }
        const mode = diff.value as VehicleSetup['differential']
        const { frontShare } = vehicleProfile.transmission
        const axle = frontShare === 1 ? 'Передняя ось. ' : frontShare > 0 ? 'Задняя ось. ' : ''
        info.textContent = axle + descriptions[mode]
        lsdSettings.hidden = mode !== 'lsd'
        tcSettings.hidden = !tc.checked
        for (const control of controls) control.display()
        describeAction()
    }

    function fill(setup: VehicleSetup) {
        diff.value = setup.differential
        preload.value = setup.lsdPreload
        drive.value = setup.lsdDrive * 100
        coast.value = setup.lsdCoast * 100
        pressure.value = setup.pressure
        if (setup.kart) {
            for (const { key, control } of kartControls) control.value = setup.kart[key]
        }
        if (setup.rearPressure !== undefined) {
            frontPsi.value = setup.pressure
            rearPsi.value = setup.rearPressure
        }
        strength.value = setup.tcStrength * 100
        abs.checked = !abs.disabled && setup.abs
        tc.checked = !tc.disabled && setup.tc
        describe()
    }

    const tabs = form.querySelectorAll<HTMLButtonElement>('[data-page]')
    const pages = form.querySelector<HTMLElement>('.garage-pages')!

    function select(page: Page) {
        for (const tab of tabs) {
            const active = tab.dataset.page === page
            tab.classList.toggle('active', active)
            document.getElementById('garage-' + tab.dataset.page)!.hidden = !active
        }
        pages.scrollTop = 0
        if (dialog.classList.contains('in-showroom')) preview(page)
    }

    for (const tab of tabs) tab.onclick = () => select(tab.dataset.page as Page)

    function open(setup: VehicleSetup,
        inMenu: boolean,
        notice: string,
        canContinue?: (proposed: VehicleSetup) => boolean) {

        dialog.classList.toggle('in-showroom', inMenu)
        describeAction = () => {
            const continuing = canContinue?.(read())
            warning.textContent = continuing ? 'Заезд продолжится с текущего места.' : notice
            apply.textContent = inMenu ? 'Для нового заезда' : continuing ? 'Применить и продолжить' : 'Начать заново'
        }
        configureVehicle()
        fill(setup)
        paint.value = driverProfile.color
        dialog.returnValue = ''
        const kart = isKart(vehicleProfile.id)
        for (const tab of tabs) {
            const page = tab.dataset.page
            tab.hidden = kart ? page === 'diff' || page === 'electronics' : page === 'balance' || page === 'grip'
        }
        dialog.showModal()
        select(kart ? 'tires' : 'diff')
    }

    function display(setup: VehicleSetup) {
        const kart = isKart(vehicleProfile.id)
        name.hidden = absState.hidden = tcState.hidden = kart
        name.textContent = names[setup.differential]
        absState.classList.toggle('armed',setup.abs)
        tcState.classList.toggle('armed',setup.tc)
    }

    function indicate(absActive: boolean, tcActive: boolean) {
        absState.classList.toggle('working',absActive)
        tcState.classList.toggle('working',tcActive)
    }

    form.oninput = describe
    document.getElementById('reset-grip')!.onclick = () => {
        for (const { key, control } of kartControls) {
            if (key === 'frontGrip' || key === 'rearGrip') control.value = 1
        }
        describe()
    }
    document.getElementById('defaults')!.onclick = () => {
        fill(defaultSetup)
        paint.value = driverProfile.color
        previewPaint(driverProfile.color)
    }
    return { dialog, open, read, display, indicate }
}
