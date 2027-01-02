import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const groups = [
    {
        title: 'Трафик',
        note: 'RX — вход, TX — выход. Интерфейс охватывает все службы. На портах TURN видны и неудачные попытки. TLS показывает полезные байты HAProxy с возможной задержкой. Эти ряды нельзя складывать.',
        gauges: [
            ['rx_mbps', 'Входящий · RX', 'Мбит/с', [30, 35]],
            ['tx_mbps', 'Исходящий · TX', 'Мбит/с', [30, 35]],
            ['turn_rx_mbps', 'Порты TURN · RX', 'Мбит/с'],
            ['turn_tx_mbps', 'Порты TURN · TX', 'Мбит/с'],
            ['tls_rx_mbps', 'TURN через TLS · RX', 'Мбит/с'],
            ['tls_tx_mbps', 'TURN через TLS · TX', 'Мбит/с']
        ]
    },
    {
        title: 'Ресурсы VPS',
        note: 'CPU включает steal. Загрузка канала показывает большее из RX и TX относительно заданной ёмкости. В старых записях использовалась сумма. Число выделений оценено по занятым UDP-портам реле.',
        gauges: [
            ['cpu_pct', 'Процессор', '%', [80, 90]],
            ['link_pct', 'Канал', '%'],
            ['memory_pct', 'Занятая память', '%'],
            ['allocations', 'Выделения TURN', 'портов']
        ]
    },
    {
        title: 'Запросы и выдача паролей',
        note: 'HAProxy считает запросы и ограничения 429. Остальные события регистрирует служба выдачи. По одному паролю возможно несколько выделений или ни одного.',
        totals: [
            ['requests', 'Запросы к HAProxy'], ['limited', 'Ограничения · 429'],
            ['issued', 'Новые пароли'], ['renewed', 'Продления'],
            ['rejected', 'Отказы в выдаче'], ['would_reject', 'Возможные отказы при наблюдении'],
            ['invalid', 'Некорректные обращения']
        ]
    },
    {
        title: 'Сетевой интерфейс',
        note: 'Ошибки и отброшенные пакеты всех служб за каждую минуту.',
        totals: [
            ['rx_errors', 'Ошибки · RX'], ['tx_errors', 'Ошибки · TX'],
            ['rx_dropped', 'Отброшено · RX'], ['tx_dropped', 'Отброшено · TX']
        ]
    },
    {
        title: 'Состояние монитора',
        note: 'Единица означает хотя бы одно срабатывание за минуту. При запуске монитор закрывает допуск до сбора данных. Решение применяется при включённом enforce. Всплеск — от 120 запросов или трёх ответов 429 за 12 отсчётов.',
        flags: [
            ['blocked', 'Рекомендована пауза выдачи'], ['warning', 'Предупреждение монитора'],
            ['burst', 'Всплеск запросов или 429'], ['missing', 'Часть метрик недоступна'],
            ['enforce', 'Применение ограничений'], ['stale', 'Устаревшее состояние у службы выдачи']
        ],
        totals: [['samples', 'Отсчёты монитора']]
    }
]

const columns = groups.flatMap(({ gauges = [], totals = [], flags = [] }) => [
    ...gauges.flatMap(([key]) => [key + '_avg', key + '_peak']),
    ...totals.map(([key]) => key),
    ...flags.map(([key]) => key)
])

async function readHistory() {
    const history = new Map()
    let lineNumber = 0
    for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
        lineNumber++
        if (!line.trim()) continue

        let row
        try {
            row = JSON.parse(line.replace(/^\uFEFF/, ''))
        } catch {
            throw new Error('Некорректный JSON в строке ' + lineNumber)
        }

        const utc = row?.utc
        const minute = typeof utc === 'string' ? Date.parse(utc) / 60000 : NaN
        if (typeof utc !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\dZ$/.test(utc) || !Number.isInteger(minute)) {
            throw new Error('Некорректная минута UTC в строке ' + lineNumber)
        }

        history.set(minute, columns.map(key => Number.isFinite(row[key]) ? row[key] : null))
    }
    if (!history.size) throw new Error('Нет минутных данных от monitor.py')

    return [...history].sort(([a], [b]) => a - b)
}

function dashboard(groups, columns, history) {
    const data = new Map(history)
    const first = history[0][0]
    const last = history.at(-1)[0]
    const byId = id => document.getElementById(id)
    const slider = byId('minute')
    const ranges = byId('range')
    const charts = []
    const format = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 5 })
    const number = value => value == null ? '—' : format.format(value)
    const time = minute => new Date(minute * 60000).toISOString().slice(0, 16).replace('T', ' ')
    const valueAt = (minute, index) => data.get(minute)?.[index] ?? null
    let start, end

    function element(parent, tag, text, className) {
        const node = document.createElement(tag)
        if (className) node.className = className
        node.textContent = text
        parent.append(node)
        return node
    }

    function addChart(grid, [key, label, unit, limits], kind) {
        const gauge = kind === 'gauges'
        const card = element(grid, 'article', '')
        const title = element(card, 'h3', label)
        element(title, 'small', unit ?? (kind === 'flags' ? '0 / 1' : 'за мин'))
        const selected = element(card, 'div', '', 'selected')
        const plot = element(card, 'div', '', 'plot')
        const canvas = element(plot, 'canvas', '')
        const axis = element(card, 'div', '', 'axis')
        const summary = element(card, 'div', '', 'summary')
        const index = columns.indexOf(gauge ? key + '_avg' : key)
        charts.push({ index, kind, limits, selected, canvas, axis, summary })
        plot.onpointermove = plot.onpointerdown = event => {
            const box = canvas.getBoundingClientRect()
            const position = (event.clientX - box.left) / box.width
            selectMinute(start + Math.floor(position * (end - start + 1)))
        }
    }

    function selectMinute(minute) {
        minute = Math.min(end, Math.max(start, minute))
        slider.value = minute
        const samples = valueAt(minute, columns.indexOf('samples'))
        byId('cursor').textContent = time(minute) + ' UTC · ' +
            (data.has(minute) ? 'отсчётов ' + number(samples) : 'нет записи')
        document.body.style.setProperty('--cursor', (minute - start + 0.5) / (end - start + 1) * 100 + '%')
        for (const { selected, index, kind } of charts) {
            const value = valueAt(minute, index)
            selected.textContent = kind === 'gauges'
                ? 'Среднее ' + number(value) + '   ·   Пик ' + number(valueAt(minute, index + 1))
                : number(value)
        }
    }

    function draw(chart) {
        const { index, kind, limits, canvas, axis, summary } = chart
        const gauge = kind === 'gauges'
        const flag = kind === 'flags'
        const count = end - start + 1
        const values = Array.from({ length: count }, (_, i) => valueAt(start + i, index))
        const peaks = gauge ? values.map((_, i) => valueAt(start + i, index + 1)) : values
        const known = values.filter(Number.isFinite)
        const sum = known.reduce((a, b) => a + b, 0)
        const validPeaks = peaks.filter(Number.isFinite)
        const peak = validPeaks.length ? Math.max(...validPeaks) : null
        const maximum = Math.max(peak ?? 0, limits?.[1] ?? 0, flag ? 1 : 0) || 1
        const width = canvas.clientWidth
        const height = canvas.clientHeight
        const ratio = window.devicePixelRatio || 1
        canvas.width = Math.round(width * ratio)
        canvas.height = Math.round(height * ratio)
        const ctx = canvas.getContext('2d')
        ctx.scale(ratio, ratio)
        const step = width / count
        const y = value => height - 4 - value / maximum * (height - 10)
        ctx.fillStyle = '#e4e8ee'
        values.forEach((value, i) => {
            if (value == null || peaks[i] == null) ctx.fillRect(i * step, 0, Math.max(1, step), height)
        })

        function line(series, color, thickness) {
            ctx.strokeStyle = color
            ctx.lineWidth = thickness
            ctx.beginPath()
            series.forEach((value, i) => {
                if (value == null) return
                if (series[i - 1] == null) ctx.moveTo(i * step, y(value))
                else ctx.lineTo(i * step, y(value))
                ctx.lineTo((i + 1) * step, y(value))
            })
            ctx.stroke()
        }

        if (gauge) line(peaks, '#d77a20', 3)
        line(values, '#007d77', 1.6)
        if (limits) {
            ctx.setLineDash([5, 4])
            limits.forEach((limit, i) => line(Array(count).fill(limit), i ? '#c13054' : '#576491', 1))
        }
        axis.replaceChildren()
        const timeOffset = count > 360 ? 5 : 11
        element(axis, 'span', time(start).slice(timeOffset))
        element(axis, 'span', 'Шкала 0 – ' + number(maximum))
        element(axis, 'span', time(end).slice(timeOffset))
        const average = number(known.length ? sum / known.length : null)
        const total = number(known.length ? sum : null)
        summary.textContent = flag ? 'Активно минут ' + total
            : (gauge ? '' : 'Всего ' + total + '   ·   ') + 'Среднее ' + average + '   ·   Пик ' + number(peak)
        element(summary, 'small', 'Минут с данными ' + known.length + ' / ' + count +
            (limits ? '   ·   Возврат ≤ ' + limits[0] + '   ·   Стоп ≥ ' + limits[1] : ''))
    }

    function showWindow(until) {
        const size = Number(ranges.value)
        end = Math.min(last, Math.max(first + size - 1, until))
        start = end - size + 1
        slider.min = start
        slider.max = end
        byId('previous').disabled = start <= first
        byId('next').disabled = end === last
        const records = history.filter(([minute]) => minute >= start && minute <= end)
        byId('period').textContent = time(start) + ' — ' + time(end) + ' UTC · минут с записью ' +
            records.length + ' из ' + size
        charts.forEach(draw)
        selectMinute(end)
    }

    for (const group of groups) {
        const section = element(byId('charts'), 'section', '')
        element(section, 'h2', group.title)
        element(section, 'p', group.note)
        const grid = element(section, 'div', '', 'grid')
        for (const kind of ['gauges', 'flags', 'totals']) {
            for (const spec of group[kind] ?? []) addChart(grid, spec, kind)
        }
    }

    byId('source').textContent = 'Выгрузка за ' + time(first) + ' — ' + time(last) + ' UTC'
    ranges.onchange = () => showWindow(last)
    byId('previous').onclick = () => showWindow(start - 1)
    byId('next').onclick = () => showWindow(end + Number(ranges.value))
    slider.oninput = () => selectMinute(Number(slider.value))
    let resize
    window.onresize = () => {
        clearTimeout(resize)
        resize = setTimeout(() => charts.forEach(draw), 100)
    }
    showWindow(last)
}

const output = process.argv[2]
if (!output) throw new Error('Укажите путь к HTML-отчёту')
const history = await readHistory()
const html = `<!doctype html>
<html lang="ru">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>TURN · История VPS</title>
<style>
* {box-sizing:border-box}
body {margin:auto; padding:30px 4vw; max-width:1440px; background:#f4f7fa; color:#172c42;
    font:15px/1.5 system-ui,sans-serif; font-variant-numeric:tabular-nums}
h1,h2,h3,p {margin:0}
h1 {font-size:clamp(28px,4vw,44px); letter-spacing:-.04em}
h2 {margin-top:32px; font-size:23px}
h3,.axis,.controls {display:flex; align-items:center; justify-content:space-between; gap:8px}
h3 {font-size:16px}
p,small,.axis,#period {color:#53667a}
p {max-width:100ch; margin:5px 0 16px}
small {display:block; font-size:12px; font-weight:400}
header {position:sticky; top:0; background:#f4f7fa; padding:12px 0; z-index:2; border-bottom:1px solid #cdd7e1}
.controls {flex-wrap:wrap}
button,select {color:white; background:#18364d; border:none; border-radius:7px; padding:8px 12px; font:inherit}
button:disabled {opacity:.4}
button:enabled,select {cursor:pointer}
input {display:block; width:100%; margin:9px 0; accent-color:#007d77}
#cursor,.selected,.teal {color:#006e68; font-weight:650}
.orange {color:#aa5707}
#period,.legend {font-size:13px}
.grid {display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,400px),1fr)); gap:14px}
article {min-width:0; padding:18px; background:white; border-radius:14px; border:1px solid #dce4eb}
.selected {margin:5px 0 12px; min-height:24px}
.plot {position:relative; cursor:crosshair; background:repeating-linear-gradient(#edf2f5 0 1px,transparent 1px 25%)}
.plot:after {content:''; position:absolute; top:0; bottom:0; left:var(--cursor); border-left:1px solid #24354c; pointer-events:none}
canvas {display:block; width:100%; height:120px}
.axis {font-size:12px; margin:4px 0 12px}
.summary {font-size:14px}
.summary small {margin-top:5px}
@media(max-width:580px){header{font-size:13px} article{padding:13px} .legend{font-size:12px}}
</style>
<h1>TURN · История VPS</h1>
<p id="source"></p>
<header>
<div class="controls">
<div>
<button id="previous" aria-label="Предыдущий период">←</button>
<select id="range" aria-label="Длина периода">
<option value="30">30 минут</option><option value="360">6 часов</option>
<option value="1440">24 часа</option><option value="10080" selected>7 суток</option>
</select>
<button id="next" aria-label="Следующий период">→</button>
</div>
<strong id="cursor"></strong>
</div>
<input id="minute" type="range" aria-label="Минута на всех графиках">
<div id="period"></div>
<div class="legend"><span class="teal">━ Среднее или счётчик</span> · <span class="orange">━ Пик</span> ·
<span style="color:#576491">┄ Возврат</span> · <span style="color:#b22448">┄ Стоп</span> · Серый фон — нет данных</div>
</header>
<p>Наведите указатель на график или переместите ползунок. Сводки под графиками рассчитаны за выбранный период.
Среднее по доступным минутам даёт каждой минуте одинаковый вес. Пик нагрузки берётся по пятисекундным отсчётам.
Крайние минуты могут быть неполными.</p>
<details><summary>Когда монитор рекомендует остановить выдачу</summary>
<p>Достаточно 35 Мбит/с в любом направлении или 90% CPU. Потеря данных интерфейса или CPU также закрывает допуск.
Для возврата нужны шесть отсчётов подряд с RX и TX до 30 Мбит/с включительно и CPU до 80% включительно.
После трёх отсчётов подряд выше границы возврата появляется предупреждение.</p></details>
<main id="charts"></main>
<script>
(${dashboard})(${JSON.stringify(groups)},${JSON.stringify(columns)},${JSON.stringify(history)})
</script>
</html>`
writeFileSync(output, html)
