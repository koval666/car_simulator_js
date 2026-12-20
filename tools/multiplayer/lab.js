import { TransportLab } from './transport.js'
import { openSignalNetwork, runDirectoryExperiment } from './nostr.js'
import { runTrystero } from './trystero.js'

const $ = id => document.getElementById(id)
const relay = 'ws://127.0.0.1:47891'
const number = value => value == null ? '—' : value.toLocaleString('ru', { maximumFractionDigits: 2 })
let lab, network, busy, graphKey, room

function log(message, error = false) {
    const row = document.createElement('div')
    const time = document.createElement('time')
    time.textContent = new Date().toLocaleTimeString('ru')
    if (error) row.className = 'error'
    row.append(time, String(message))
    const list = $('events')
    list.prepend(row)
    if (list.childElementCount > 120) list.lastChild.remove()
}

function draw(size, active, links, via) {
    const key = JSON.stringify([size, active, via, links.map(l => [l.a, l.b, l.open, l.id])])
    if (key === graphKey) return
    graphKey = key
    const positions = new Map()
    const count = size - active.length
    const elements = []
    let driver = 0
    for (let id = 1; id <= size; id++) {
        const role = active.indexOf(id)
        const angle = (driver / count) * Math.PI * 2 + (size === 5 ? 0 : Math.PI / 2)
        const [x, y] = [[300,96],[207,231],[393,231]][role]
            ?? [300 + 268 * Math.cos(angle), 175 + 153 * Math.sin(angle)]
        if (role < 0) driver++
        positions.set(id, { x, y })
        const color = role < 0 ? 'var(--text)' : role === 0 ? 'var(--lime)' : 'var(--blue)'
        elements.push(`<circle cx="${x}" cy="${y}" r="${role < 0 ? 18 : 24}" fill="${color}" stroke="#131a20" stroke-width="3"/>
            <text x="${x}" y="${y + 5}">${id}</text>`)
    }
    const lines = links.map(link => {
        const a = positions.get(link.a)
        const b = positions.get(link.b)
        const forwarding = [link.a, link.b].includes(via) && [link.a, link.b].some(id => id === 1 || id === 5)
        const color = !link.open ? '#58616a' : forwarding ? '#ffc764' : link.a === 1 ? '#a5d856' : '#479db9'
        return `<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke="${color}" stroke-width="${forwarding ? 4 : 1.6}">
            <title>Связь №${link.id} · ${link.a} ↔ ${link.b}</title></line>`
    })
    $('graph').innerHTML = lines.concat(elements).join('')
}

function refresh() {
    const r = lab?.report()
    const size = Number($('size').value)
    draw(size, r?.active ?? [1,2,3], r?.links ?? [], r?.via)
    $('route').textContent = r?.via ? `1 ↔ ${r.via} ↔ 5` : ''
    $('cut').textContent = r?.disconnected ? 'Восстановить связь 1 ↔ 5' : 'Разорвать связь 1 ↔ 5'
    const rows = [
        ['Связи / каналы', r ? r.links.filter(l => l.open).length + ' / ' + r.links.reduce((n,l) => n + l.channels, 0) : '—'],
        ['Состояние сверено', (r?.synced ?? 0) + ' из ' + size],
        ['Средний RTT, мс', number(r?.rttMs)],
        ['Снимки · отправлено / принято', number(r?.sent) + ' / ' + number(r?.received)],
        ['Потери / устарели', number(r?.dropped) + ' / ' + number(r?.stale)],
        ['Очередь · пик, Б / пропуски', number(r?.peakBufferedAmount) + ' / ' + number(r?.skipped)],
        ['События / пик задержки, мс', number(r?.reliable) + ' / ' + number(r?.peakReliableMs)],
        ['Через резерв', number(r?.forwarded)],
        ['Отправлено, КиБ', number(r && r.bytes / 1024)]
    ]
    $('stats').innerHTML = rows.map(([name,value]) => `<div><dt>${name}</dt><dd>${value}</dd></div>`).join('')
}

function controls() {
    for (const id of ['size','start','directory','compare','host','join']) $(id).disabled = busy || !!lab || !!room
    $('leave').disabled = busy || !room
    for (const id of ['stop','swap','cut','burst']) $(id).disabled = busy || !lab
    $('status').textContent = busy || (lab ? 'Обмен идёт' : room ? 'Опыт в двух вкладках' : 'Ожидание запуска')
    refresh()
}

function action(id, title, perform) {
    $(id).onclick = async () => {
        busy = title
        controls()
        log(title)
        try {
            await perform()
        } catch (error) {
            log(error.message || error, true)
            stop()
        } finally {
            busy = null
            controls()
        }
    }
}

function stop() {
    lab?.close()
    network?.close()
    lab = network = null
}

action('start', 'Установка соединений', async () => {
    const size = Number($('size').value)
    network = await openSignalNetwork({ size, relayUrl: relay + '/a' })
    lab = new TransportLab({ size, signal: network.signal, log })
    lab.setLoss(Number($('loss').value))
    await lab.start()
})
action('stop', 'Остановка обмена', stop)
action('swap', 'Замена резерва', () => lab.swapReserve())
action('cut', 'Смена маршрута', () => lab.report().disconnected ? lab.reconnect() : lab.disconnect())
action('burst', 'Импульс нагрузки', () => lab.burst())
action('directory', 'Проверка каталога', async () => {
    const relayUrls = ['/a','/b','/reject','/offline'].map(path => relay + path)
    await runDirectoryExperiment({ relayUrls, log })
    log('Проверка каталога завершена')
})
action('compare', 'Сравнение с Trystero', () => runTrystero(log))
action('host', 'Публикация локальной комнаты', async () => {
    const { hostLocalRoom } = await import('./room.js')
    room = await hostLocalRoom({ relayUrl: relay + '/a', log })
})
action('join', 'Поиск локальной комнаты', async () => {
    const { joinLocalRoom } = await import('./room.js')
    room = await joinLocalRoom({ relayUrl: relay + '/a', log })
})
action('leave', 'Выход из локальной комнаты', async () => {
    const previous = room
    room = null
    await previous.close()
})
$('loss').oninput = () => {
    $('percent').textContent = $('loss').value + '%'
    lab?.setLoss(Number($('loss').value))
}
$('size').onchange = refresh
window.addEventListener('pagehide', () => {
    stop()
    Promise.resolve(room?.close()).catch(() => {})
    room = null
})
window.addEventListener('pageshow', controls)
setInterval(() => { if (lab) refresh() }, 300)
log('Запустите WebRTC или выберите отдельный опыт с каталогом или Trystero.')
controls()
