import { hidFullScale } from './simucubeConstantForce'

const windowMs = 3000

export function setupLiveForceChart(panel: HTMLElement) {
    const chart = panel.querySelector<HTMLCanvasElement>('#force-chart')!
    const context = chart.getContext('2d')!
    const latest = panel.querySelector<HTMLElement>('#force-latest')!
    const peak = panel.querySelector<HTMLElement>('#force-peak')!
    const requestedPeak = panel.querySelector<HTMLElement>('#force-requested-peak')!
    const limitLabel = panel.querySelector<HTMLElement>('#force-limit-value')!
    const samples: { at: number, requestedUnits: number, units: number }[] = []
    let peakPercent = 100
    let requestedPeakUnits = 0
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
        const limit = hidFullScale * peakPercent / 100
        limitLabel.textContent = label(limit)
        requestedPeak.textContent = last ? (requestedPeakUnits * 100 / hidFullScale).toFixed(1) + '%' : '—'
        requestedPeak.classList.toggle('exceeded', requestedPeakUnits > limit)
        context.clearRect(0, 0, chart.width, chart.height)
        context.font = '22px system-ui'
        context.textAlign = 'right'
        const left = 74
        const right = chart.width - (maximumNm === undefined ? 12 : 84)
        const bottom = chart.height - 42
        const height = bottom - 24
        let visiblePeak = hidFullScale
        for (const sample of samples) visiblePeak = Math.max(visiblePeak, Math.abs(sample.requestedUnits))
        const step = Math.ceil(visiblePeak / hidFullScale * 5) * 5
        const top = step * 4
        const ordinate = (percent: number) => bottom - height * percent / top
        for (const percent of [0, step, 2 * step, 3 * step, top]) {
            const y = ordinate(percent)
            context.fillStyle = '#aec2d4'
            context.fillText(percent + '%', left - 10, y + 7, left - 12)
            if (maximumNm !== undefined && percent <= 100) {
                context.fillText((maximumNm * percent / 100).toFixed(1), chart.width - 8, y + 7)
            }
            context.fillStyle = '#314254'
            context.fillRect(left, y, right - left, 2)
        }
        context.fillStyle = '#aec2d4'
        context.fillText('−3 с', left + 42, bottom + 30)
        context.fillText('0 с', right, bottom + 30)
        if (maximumNm !== undefined) context.fillText('Н·м', chart.width - 8, bottom + 30)
        const boundary = ordinate(peakPercent)
        context.strokeStyle = '#ffcc81'
        context.lineWidth = 3
        context.setLineDash([11, 7])
        context.beginPath()
        context.moveTo(left, boundary)
        context.lineTo(right, boundary)
        context.stroke()
        context.setLineDash([])
        if (!last) return
        lastDraw = last.at
        const normal = new Path2D()
        const excess = new Path2D()
        let previous: { at: number, x: number, y: number, path: Path2D } | undefined
        for (const { at, requestedUnits } of samples) {
            const x = right - (last.at - at) / windowMs * (right - left)
            const y = ordinate(Math.abs(requestedUnits) * 100 / hidFullScale)
            const path = y < boundary ? excess : normal
            if (!previous || at - previous.at > 50) {
                path.moveTo(x, y)
            } else if (previous.path !== path) {
                const cross = previous.x + (x - previous.x) * (boundary - previous.y) / (y - previous.y)
                previous.path.lineTo(cross, boundary)
                path.moveTo(cross, boundary)
            }
            path.lineTo(x, y)
            previous = { at, x, y, path }
        }
        context.lineWidth = 5
        context.lineCap = 'round'
        context.lineJoin = 'round'
        context.strokeStyle = '#63e2db'
        context.stroke(normal)
        context.strokeStyle = '#ff454f'
        context.stroke(excess)
        context.lineCap = 'butt'
    }

    function record(at: number, requestedUnits: number, units: number, visible: boolean) {
        samples.push({ at, requestedUnits, units })
        while (samples[0].at < at - windowMs) samples.shift()
        requestedPeakUnits = Math.max(requestedPeakUnits, Math.abs(requestedUnits))
        peakUnits = Math.max(peakUnits, Math.abs(units))
        if (visible && at - lastDraw >= 75) draw()
    }

    function setScale(percent: number, driverMaxNm?: number) {
        peakPercent = percent
        maximumNm = driverMaxNm
        draw()
    }

    function reset() {
        samples.length = 0
        requestedPeakUnits = peakUnits = lastDraw = 0
        draw()
    }

    return { reset, record, draw, setScale }
}
