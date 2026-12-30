import type { Instruments } from '../simulation/telemetry'
import { vehicleProfile } from '../vehicle/coupe'

const hud = document.querySelector<HTMLElement>('.hud')!
const engineStatus = document.getElementById('engine')!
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
    const { engine, transmission } = vehicleProfile
    const engineRpm = Math.round(drive.omega * 30 / Math.PI)
    const canUpshift = drive.gear > 0 && drive.gear < transmission.gearRatios.length

    display(gear, drive.gear < 0 ? 'R' : drive.gear === 0 ? 'N' : String(drive.gear))
    display(speed, String(Math.round(Math.hypot(car.linear[0], car.linear[2]) * 3.6)))
    display(direction, car.speed < -.05 ? '↓' : '')
    tach.style.setProperty('--revs', Math.min(100, engineRpm / engine.revLimit * 100) + '%')
    tach.classList.toggle('limit', drive.revLimiterActive || engineRpm >= engine.revLimit)
    hud.classList.toggle('shift-now', canUpshift && engineRpm >= transmission.upshiftRpm)
    absSignal.classList.toggle('active', car.absActive)
    tcSignal.classList.toggle('active', car.tcActive)
    display(engineStatus, drive.cranking ? 'Запуск…' : drive.stalled && !showStarter ? 'Заглох' : '')
    display(rpm, engineRpm + ' об/мин')
    display(hand, car.handbrake ? 'Ручник' : '')
}
