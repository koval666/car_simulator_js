type WheelReading = {
    travel: number
    deflection: number
    load: number
    utilization: number
    patch: { samples: readonly { load: number }[] }
}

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

function displayPatch(dots: HTMLElement[], samples: readonly { load: number }[]) {
    for (const [index, dot] of dots.entries()) {
        const load = samples[index].load
        const label = load > 0 && load < 1 ? '<1 Н' : Math.round(load) + ' Н'
        if (dot.title === label) continue
        dot.title = label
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

export function updateInstruments(wheels: readonly WheelReading[], roll: number) {
    display(rollDisplay, decimal(roll * 180 / Math.PI) + '°')
    for (const [index, wheel] of wheels.entries()) {
        const row = rows[index]
        displayPatch(row.dots, wheel.patch.samples)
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
