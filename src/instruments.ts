import { stepsPerSecond } from './clock'
import type { Wheel } from './contact'
import { Euler, type Vector3 } from 'three'
import type { Dynamics } from './dynamics'

const angles = new Euler()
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

function displayPatch(dots: HTMLElement[], wheel: Wheel) {
    for (const [index, dot] of dots.entries()) {
        const load = wheel.patch.samples[index].load
        const part = wheel.traction[index]
        const label = load > 0 && load < 1 ? '<1 Н' : Math.round(load) + ' Н'
        const force = label + ' сейчас'
        let title = force
        if (part.appliedLoad > 0) {
            title += '\nЗа шаг · нагрузка ' + Math.round(part.appliedLoad) + ' Н' +
                '\nВперёд ' + decimal(part.impulseX * stepsPerSecond) + ' Н · влево ' +
                decimal(part.impulseY * stepsPerSecond) + ' Н' +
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

export function updateInstruments(car: Dynamics,
    acceleration: Vector3,
    handbrake: number,
    diagnostics: boolean) {
    const { drive, roll, wheels } = car
    display(gear, drive.gear < 0 ? 'R' : drive.gear === 0 ? 'N' : String(drive.gear))
    display(speed, String(Math.round(Math.hypot(car.linear.x, car.linear.z) * 3.6)))
    display(direction, Math.abs(car.speed) < .05 ? '·' : car.speed > 0 ? '↑' : '↓')
    const engineStatus = drive.cranking ? 'Запуск…' : drive.stalled ? 'Заглох' : Math.round(drive.omega * 30 / Math.PI) + ' об/мин'
    display(rpm, engineStatus)
    display(hand, handbrake ? 'Ручник' : '')
    if (!diagnostics) return

    const degrees = 180 / Math.PI
    angles.setFromQuaternion(car.orientation, 'YXZ')
    display(bodyData, [
        'Тангаж ' + decimal(angles.x * degrees) + '° · Рыскание ' + decimal(car.angular.y * degrees) + '°/с',
        'Вперёд / влево ' + decimal(-acceleration.z) + ' / ' + decimal(-acceleration.x) + ' м/с²',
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
