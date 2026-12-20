import { hidFullScale } from '../../ffb/hid/simucubeConstantForce'
import type { ForceLevels } from '../../ffb/liveForceMetrics'

const windowMs = 3000

export function setupLiveForceChart(panel: HTMLElement) {
    const chart = panel.querySelector<HTMLCanvasElement>('#force-chart')!
    const context = chart.getContext('2d')!
    const latest = panel.querySelector<HTMLElement>('#force-latest')!
    const peak = panel.querySelector<HTMLElement>('#force-peak')!
    const requestedPeak = panel.querySelector<HTMLElement>('#force-requested-peak')!
    const limitLabel = panel.querySelector<HTMLElement>('#force-limit-value')!
    const samples: (ForceLevels & { at: number })[] = []
    const lines = [
        { key: 'scaledUnits', id: 'raw', color: '#c4adff' },
        { key: 'requestedUnits', id: 'request', color: '#85c4ff' },
        { key: 'peakLimitedUnits', id: 'capped', color: '#ffcc81' },
        { key: 'units', id: 'output', color: '#63e2db' },
    ] as const
    const traces = lines.map(line => {
        const toggle = panel.querySelector<HTMLInputElement>('#force-' + line.id)!
        toggle.onchange = draw
        return { ...line, toggle }
    })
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
        let filtered = false
        let clipped = false
        let rising = false
        for (const sample of samples) {
            visiblePeak = Math.max(visiblePeak, Math.abs(sample.requestedUnits), Math.abs(sample.scaledUnits))
            filtered ||= Math.round(sample.scaledUnits) !== sample.requestedUnits
            clipped ||= sample.requestedUnits !== sample.peakLimitedUnits
            rising ||= sample.peakLimitedUnits !== sample.units
        }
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
        const excess = new Path2D()
        context.lineWidth = 5
        context.lineCap = 'round'
        context.lineJoin = 'round'
        const [, request, capped, output] = traces
        const showCapped = capped.toggle.checked || (!rising && output.toggle.checked)
        const showRequest = request.toggle.checked || (!clipped && showCapped)
        for (const { key, toggle, color } of traces) {
            if (!toggle.checked) continue
            if (key === 'scaledUnits' && !filtered && showRequest) continue
            if (key === 'requestedUnits' && !clipped && showCapped && requestedPeakUnits <= limit) continue
            if (key === 'peakLimitedUnits' && !rising && output.toggle.checked) continue
            const normal = new Path2D()
            let previousPath: Path2D | undefined
            let previousX = 0
            let previousY = 0
            let previousAt = 0
            for (const sample of samples) {
                const x = right - (last.at - sample.at) / windowMs * (right - left)
                const y = ordinate(Math.abs(sample[key]) * 100 / hidFullScale)
                const path = key === 'requestedUnits' && y < boundary ? excess : normal
                if (!previousPath || sample.at - previousAt > 50) {
                    path.moveTo(x, y)
                } else if (previousPath !== path) {
                    const cross = previousX + (x - previousX) * (boundary - previousY) / (y - previousY)
                    previousPath.lineTo(cross, boundary)
                    path.moveTo(cross, boundary)
                }
                path.lineTo(x, y)
                previousPath = path
                previousX = x
                previousY = y
                previousAt = sample.at
            }
            context.strokeStyle = color
            context.stroke(normal)
        }
        context.strokeStyle = '#ff454f'
        context.stroke(excess)
        context.lineCap = 'butt'
    }

    function record(at: number, levels: ForceLevels, visible: boolean) {
        samples.push({ at, ...levels })
        while (samples[0].at < at - windowMs) samples.shift()
        requestedPeakUnits = Math.max(requestedPeakUnits, Math.abs(levels.requestedUnits))
        peakUnits = Math.max(peakUnits, Math.abs(levels.units))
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
