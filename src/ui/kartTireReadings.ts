import type { Instruments } from '../simulation/telemetry'
import { kPaPerPsi } from '../vehicle/profile'

export function createKartTireReadings(panel: HTMLElement) {
    const heading = document.createElement('strong')
    heading.textContent = 'Сейчас в заезде'
    panel.append(heading)

    const positions = ['Переднее левое', 'Переднее правое', 'Заднее левое', 'Заднее правое']
    const rows = positions.map(position => {
        const label = document.createElement('span')
        label.textContent = position
        const pressure = document.createElement('b')
        const temperature = document.createElement('b')
        panel.append(label, pressure, temperature)
        return { pressure, temperature }
    })

    let previous: Instruments['kartTires']
    return (tires: Instruments['kartTires']) => {
        if (tires === previous) return
        previous = tires
        panel.hidden = !tires
        rows.forEach((row, index) => {
            const tire = tires?.[index]
            row.pressure.textContent = tire ? `${(tire.pressure / kPaPerPsi).toFixed(2)} psi` : ''
            row.temperature.textContent = tire ? `${tire.temperature.toFixed(1)} °C` : ''
        })
    }
}
