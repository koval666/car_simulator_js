import type { Instruments } from '../simulation/telemetry'
import { revLimit, topGear } from '../physics/powertrain'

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
export function display(element: HTMLElement, value: string) {
    if (element.textContent !== value) element.textContent = value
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
