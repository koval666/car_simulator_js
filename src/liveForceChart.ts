import { hidFullScale } from './simucubeConstantForce'

const windowMs = 3000

export function setupLiveForceChart(panel: HTMLElement) {
    const chart = panel.querySelector<HTMLCanvasElement>('#force-chart')!
    const context = chart.getContext('2d')!
    const latest = panel.querySelector<HTMLElement>('#force-latest')!
    const peak = panel.querySelector<HTMLElement>('#force-peak')!
    const samples: { at: number, units: number }[] = []
    let maximumNm: number | undefined
    let peakUnits = 0
    let lastDraw = 0

    function label(units: number) {
        const ratio = Math.abs(units) / hidFullScale
        const percent = (ratio * 100).toFixed(1) + '%'
        return maximumNm === undefined ? percent : percent + ' ≈ ' + (ratio * maximumNm).toFixed(2) + ' Н·м'
    }

    function draw() {
        const last = samples.at(-1)
        latest.textContent = last ? label(last.units) : '—'
        peak.textContent = last ? label(peakUnits) : '—'
        context.clearRect(0, 0, chart.width, chart.height)
        context.font = '22px system-ui'
        context.textAlign = 'right'
        const left = 74
        const right = chart.width - (maximumNm === undefined ? 12 : 84)
        const bottom = chart.height - 42
        const height = bottom - 24
        for (const percent of [0, 25, 50, 75, 100]) {
            const y = bottom - height * percent / 100
            context.fillStyle = '#aec2d4'
            context.fillText(percent + '%', left - 10, y + 7)
            if (maximumNm !== undefined) {
                context.fillText((maximumNm * percent / 100).toFixed(1), chart.width - 8, y + 7)
            }
            context.fillStyle = percent === 100 ? '#a06948' : '#314254'
            context.fillRect(left, y, right - left, 2)
        }
        context.fillStyle = '#aec2d4'
        context.fillText('−3 с', left + 42, bottom + 30)
        context.fillText('0 с', right, bottom + 30)
        if (maximumNm !== undefined) context.fillText('Н·м', chart.width - 8, bottom + 30)
        if (!last) return
        lastDraw = last.at
        context.strokeStyle = '#63e2db'
        context.lineWidth = 4
        context.lineJoin = 'round'
        context.beginPath()
        let previous = -Infinity
        for (const { at, units } of samples) {
            const x = right - (last.at - at) / windowMs * (right - left)
            const y = bottom - height * Math.abs(units) / hidFullScale
            if (at - previous > 50) context.moveTo(x, y)
            else context.lineTo(x, y)
            context.fillStyle = Math.abs(units) === hidFullScale ? '#ff995f' : '#63e2db'
            context.fillRect(x - 3, y - 3, 6, 6)
            previous = at
        }
        context.stroke()
    }

    function record(at: number, units: number) {
        samples.push({ at, units })
        while (samples[0].at < at - windowMs) samples.shift()
        peakUnits = Math.max(peakUnits, Math.abs(units))
        if (at - lastDraw >= 75) draw()
    }

    function setDriverMaximum(driverMaxNm?: number) {
        maximumNm = driverMaxNm
        draw()
    }

    function reset(driverMaxNm?: number) {
        samples.length = 0
        peakUnits = lastDraw = 0
        setDriverMaximum(driverMaxNm)
    }

    reset()
    return { reset, record, draw, setDriverMaximum }
}
