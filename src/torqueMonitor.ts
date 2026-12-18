import { stepsPerSecond } from './clock'
import type { Dynamics } from './dynamics'
import { steeringTorque } from './steeringTorque'

function slider(name: string, max: number, initial: number) {
    const row = document.createElement('label')
    const caption = document.createElement('span')
    const input = document.createElement('input')
    input.type = 'range'
    input.min = '0'
    input.max = String(max)
    input.valueAsNumber = initial
    input.name = name
    input.style.cssText = 'display:block;width:100%;margin:4px 0 10px'
    row.append(caption,input)
    return { row, caption, input }
}

export function createTorqueMonitor() {
    const panel = document.createElement('div')
    const label = document.createElement('div')
    const chart = document.createElement('canvas')
    chart.width = 540
    chart.height = 130
    chart.style.cssText = 'width:100%;height:auto;grid-area:auto'
    const context = chart.getContext('2d')!
    const rates = document.createElement('div')
    panel.style.cssText = 'font:12px/1.5 monospace;margin-top:12px;white-space:pre-line'
    const smoothing = slider('smoothing',100,50)
    const peakLimit = slider('peakLimit',25,0)
    panel.append(label,chart,smoothing.row,peakLimit.row,rates)
    const raw = new Float32Array(stepsPerSecond * 3)
    const limited = new Float32Array(raw.length)
    let cursor = 0
    let preview = 0
    let start = 0
    let steps = 0
    let polls = 0
    let lastDraw = -Infinity

    let delta = Infinity
    let limit = Infinity

    function filter(value: number) {
        const target = Math.max(-limit, Math.min(limit,value))
        if (delta === Infinity) return target
        return preview + Math.max(-delta,Math.min(delta,target-preview))
    }

    function configure() {
        const amount = smoothing.input.valueAsNumber
        const rate = amount ? 30 * (110-amount) / (1.2*amount) : Infinity
        delta = rate / stepsPerSecond
        limit = peakLimit.input.valueAsNumber || Infinity
        smoothing.caption.textContent = 'Сглаживание ' + amount + '%' +
            (amount ? ' · ' + rate.toFixed(1) + ' Н·м/с' : ' · выкл.')
        peakLimit.caption.textContent = 'Предел момента · ' + (limit === Infinity ? 'выкл.' : limit + ' Н·м')
        preview = 0
        for (let i = 0; i < raw.length; i++) {
            const index = (cursor+i)%raw.length
            preview = filter(raw[index])
            limited[index] = preview
        }
        lastDraw = -Infinity
    }
    smoothing.input.oninput = peakLimit.input.oninput = configure
    configure()

    function reset() {
        raw.fill(0)
        limited.fill(0)
        start = steps = polls = preview = cursor = 0
        lastDraw = -Infinity
        rates.textContent = ''
    }

    function sample(car: Dynamics) {
        const torque = steeringTorque(car)
        raw[cursor] = torque
        preview = filter(raw[cursor])
        limited[cursor] = preview
        cursor = (cursor+1) % raw.length
        steps++
    }

    function plot(data: Float32Array, color: string, scale: number) {
        context.beginPath()
        context.strokeStyle = color
        for (let i = 0; i < data.length; i++) {
            context.lineTo(i*.5,65-data[(i+cursor)%data.length]*scale)
        }
        context.stroke()
    }

    function frame(now: number, polled: boolean, visible: boolean) {
        if (polled) polls++
        if (!start) start = now
        if (now-start >= 1000) {
            const hz = 1000/(now-start)
            rates.textContent = 'Физика ' + Math.round(steps*hz) + ' Гц · Опрос руля ' + Math.round(polls*hz)
                + ' Гц\nFFB отключён · 0 отправок · интервал —'
            steps = polls = 0
            start = now
        }
        if (!visible || now-lastDraw < 50) return
        lastDraw = now
        const last = raw[(cursor+raw.length-1)%raw.length]
        label.textContent = 'Руль · 3 с · Н·м\nРасчёт ' + last.toFixed(2) + ' · Итог ' + preview.toFixed(2)
        let peak = 10
        for (const value of raw) peak = Math.max(peak,Math.abs(value))
        context.clearRect(0,0,540,130)
        context.fillStyle = '#829ab4'
        context.fillRect(0,64,540,2)
        context.lineWidth = 3
        plot(raw,'#65f1fa',60/peak)
        plot(limited,'#ffb157',60/peak)
    }

    return { panel, sample, frame, reset }
}
