import { Euler, type Quaternion } from 'three'
import type { Instruments } from '../simulation/telemetry'
import { revLimit, topGear } from '../physics/powertrain'

const angles = new Euler()
const hud = document.querySelector<HTMLElement>('.hud')!
const engine = document.getElementById('engine')!
const tach = document.querySelector<HTMLElement>('.tach')!
const absSignal = document.getElementById('abs-signal')!
const tcSignal = document.getElementById('tc-signal')!
const gear = document.getElementById('gear')!
const speed = document.getElementById('speed')!
const direction = document.getElementById('direction')!
const rpm = document.getElementById('rpm')!
const hand = document.getElementById('hand')!
const bodyData = document.getElementById('body-data')!
const tireData = document.getElementById('tire-data')!
const wheelData = document.getElementById('wheel-data')!
const rollDisplay = document.getElementById('roll')!
const table = document.querySelector('tbody')!
const rows = ['ПЛ', 'ПП', 'ЗЛ', 'ЗП'].map(name => {
    const row = table.insertRow()
    const label = row.insertCell()
    const patch = document.createElement('span')
    patch.className = 'patch'
    const dots = Array.from({ length: 9 }, () => document.createElement('span'))
    patch.append(...dots)
    label.append(name, patch)
    const travel = row.insertCell()
    const deflection = row.insertCell()
    const load = row.insertCell()
    const grip = row.insertCell()
    return { travel, deflection, load, grip, dots }
})

function displayPatch(dots: HTMLElement[], wheel: NonNullable<Instruments['wheels']>[number]) {
    for (const [index, dot] of dots.entries()) {
        const part = wheel.contacts[index]
        const load = part.load
        const label = load > 0 && load < 1 ? '<1 Н' : Math.round(load) + ' Н'
        const force = label + ' сейчас'
        let title = force
        if (part.appliedLoad > 0) {
            title += '\nЗа шаг · нагрузка ' + Math.round(part.appliedLoad) + ' Н' +
                '\nВперёд ' + decimal(part.fx) + ' Н · влево ' +
                decimal(part.fy) + ' Н' +
                '\nПредел ' + decimal(part.capacity) + ' Н · скольжение ' +
                decimal(part.slipRatio * 100) + '% · увод ' + decimal(part.slipAngle * 180 / Math.PI) + '°'
        }
        if (dot.title !== title) dot.title = title
        if (dot.dataset.load === label) continue
        dot.dataset.load = label
        if (load <= 0) dot.style.background = ''
        else if (load < 450) dot.style.background = `color-mix(in srgb, #157ca0, #65f1fa ${load / 4.5}%)`
        else dot.style.background = `color-mix(in srgb, #65f1fa, #ffb157 ${Math.min(100, (load - 450) / 4.5)}%)`
    }
}

function display(element: HTMLElement, value: string) {
    if (element.textContent !== value) element.textContent = value
}

function decimal(value: number) {
    return (Math.round(value * 10) / 10).toFixed(1).replace('.', ',')
}

export function showCockpit(inside: boolean) {
    hud.classList.toggle('cockpit', inside)
}

export function updateInstruments(car: Instruments, showStarter: boolean) {
    const { drive } = car
    display(gear, drive.gear < 0 ? 'R' : drive.gear === 0 ? 'N' : String(drive.gear))
    display(speed, String(Math.round(Math.hypot(car.linear[0], car.linear[2]) * 3.6)))
    display(direction, car.speed < -.05 ? '↓' : '')
    const fraction = Math.min(1, drive.omega * 30 / Math.PI / revLimit)
    tach.style.setProperty('--revs', Math.round(fraction * 100) + '%')
    tach.classList.toggle('limit', fraction >= .94)
    hud.classList.toggle('shift-now', fraction >= .94 && drive.gear > 0 && drive.gear < topGear)
    absSignal.classList.toggle('active', car.absActive)
    tcSignal.classList.toggle('active', car.tcActive)
    display(engine, drive.cranking ? 'Запуск…' : drive.stalled && !showStarter ? 'Заглох' : '')
    display(rpm, Math.round(drive.omega * 30 / Math.PI) + ' об/мин')
    display(hand, car.handbrake ? 'Ручник' : '')
}

export function updateDiagnostics(car: Instruments, acceleration: number[], orientation: Quaternion) {
    const { drive, roll, wheels } = car
    if (!wheels) return

    const degrees = 180 / Math.PI
    angles.setFromQuaternion(orientation, 'YXZ')
    display(bodyData, [
        'Тангаж ' + decimal(angles.x * degrees) + '° · Рыскание ' + decimal(car.yawRate * degrees) + '°/с',
        'Вперёд / влево ' + decimal(-acceleration[2]) + ' / ' + decimal(-acceleration[0]) + ' м/с²',
        'Скольжение сцепления ' + Math.round(drive.clutchSlip * 30 / Math.PI) + ' об/мин'
    ].join('\n'))
    const moments = wheels.map((w, i) => ['ПЛ','ПП','ЗЛ','ЗП'][i] +
        decimal(w.omega).padStart(7) + String(Math.round(w.driveTorque)).padStart(7) +
        String(Math.round(w.brakeTorque)).padStart(7) + decimal(w.patchMoment).padStart(8))
    display(wheelData, ['    рад/с привод тормоз   Mz Н·м', ...moments].join('\n'))

    const tires = wheels.map((w,i) => ['ПЛ','ПП','ЗЛ','ЗП'][i] +
        decimal(w.tire.temperature).padStart(6) + Math.round(w.tire.pressure).toString().padStart(5) +
        (100*w.tire.wear).toFixed(3).padStart(8) + decimal(w.camber*degrees).padStart(7))
    display(tireData, ['      °C  кПа   Износ % Развал°', ...tires,
        'Δω задних ' + decimal(wheels[2].omega-wheels[3].omega) + ' рад/с',
        'Блокировка ' + decimal(drive.lockingTorque) + ' Н·м'].join('\n'))

    display(rollDisplay, decimal(roll * 180 / Math.PI) + '°')
    for (const [index, wheel] of wheels.entries()) {
        const row = rows[index]
        displayPatch(row.dots, wheel)
        display(row.travel, decimal(wheel.travel * 1000))
        display(row.deflection, decimal(wheel.deflection * 1000))
        display(row.grip, wheel.load > 0 ? Math.round(wheel.utilization * 100) + '%' : '—')
        const load = Math.round(wheel.load)
        if (row.load.textContent !== String(load)) {
            row.load.textContent = String(load)
            row.load.style.setProperty('--bar', Math.min(100, load / 80) + '%')
            row.load.classList.toggle('unloaded', load === 0)
        }
    }
}
