import { Fleet } from './fleet.js'

const labels = {
    handoff: 'Передать роль',
    ack: 'Потерять ответ',
    crash: 'Оборвать связь',
    second: 'Второй резерв',
    quorum: 'Без большинства',
    freeze: 'Сбой при передаче',
    restore: 'Восстановить связь'
}
const element = id => document.getElementById(id)
const start = element('start')
const stop = element('stop')
const actions = element('actions')
const status = element('status')
const authority = element('authority')
let fleet
let busy = false
let available = []

function format(value) {
    return value == null ? '—' : value.toLocaleString('ru-RU', { maximumFractionDigits: 1 })
}

function row(values, className = '') {
    const tr = document.createElement('tr')
    tr.className = className
    for (const value of values) {
        const cell = tr.insertCell()
        cell.textContent = value ?? '—'
    }
    return tr
}

function participant(node, view) {
    const reserve = view.reserves.indexOf(node.id)
    const host = view.host === node.id
    const role = host ? 'Хост' : reserve >= 0 ? `Резерв ${reserve + 1}` : 'Водитель'
    const style = host ? 'host' : reserve >= 0 ? 'reserve' : ''
    return row([
        node.id, node.online ? role : 'Нет связи', node.generation, node.ready ? 'Да' : 'Нет',
        node.seen, format(node.ageMs), format(node.hz), format(node.rttMs), format(node.lossPct)
    ], node.online ? style : 'offline')
}

function transition(result) {
    return row([
        labels[result.action] ?? result.action, `${result.from} → ${result.to ?? '—'}`,
        format(result.gapMs), format(result.firstMs), format(result.confirmedMs), result.stale
    ])
}

function updateControls() {
    start.disabled = busy
    start.textContent = fleet ? 'Начать заново' : 'Запустить 5 узлов'
    stop.disabled = !fleet
    for (const button of actions.children) {
        button.disabled = busy || !available.includes(button.value)
    }
}

function render(view) {
    available = view.actions
    updateControls()
    status.textContent = view.status
    element('generation').textContent = `Поколение ${view.generation ?? '—'}`
    authority.textContent = view.confirmed ? 'Полномочия подтверждены' : 'Нет подтверждения'
    authority.classList.toggle('confirmed', view.confirmed)
    element('host').textContent = view.host ?? '—'
    element('first').textContent = view.reserves[0] ?? '—'
    element('second').textContent = view.reserves[1] ?? '—'
    element('links').textContent = `Связи · ${view.connections}   /   Каналы · ${view.channels}`
    element('nodes').replaceChildren(...view.nodes.map(node => participant(node, view)))
    element('results').replaceChildren(...view.results.map(transition))
    const events = element('events')
    const log = view.log.join('\n')
    if (events.textContent !== log) events.textContent = log
}

function close() {
    fleet?.close()
    fleet = undefined
    busy = false
    available = []
    updateControls()
    status.textContent = 'Обмен остановлен. Показаны последние замеры.'
    authority.textContent = 'Остановлено'
    authority.classList.remove('confirmed')
}

async function run(action) {
    if (!action) {
        fleet?.close()
        fleet = new Fleet(render)
        available = []
        status.textContent = 'Устанавливаем связи…'
    }
    const current = fleet
    busy = true
    updateControls()
    element('error').textContent = ''
    try {
        if (action) await current.run(action)
        else await current.start()
    } catch (error) {
        if (fleet !== current) return
        if (!action) close()
        element('error').textContent = error.message
    } finally {
        if (fleet === current) {
            busy = false
            updateControls()
        }
    }
}

for (const [action, label] of Object.entries(labels)) {
    const button = document.createElement('button')
    button.textContent = label
    button.value = action
    button.onclick = () => run(action)
    actions.append(button)
}
start.onclick = () => run()
stop.onclick = close
window.addEventListener('pagehide', close)
updateControls()
