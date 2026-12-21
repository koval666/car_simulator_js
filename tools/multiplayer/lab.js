import { configurePhoneCheck } from './phoneCheck.js'
import { TransportLab } from './transport.js'
import { externalRelay, openSignalNetwork, runDirectoryExperiment } from './nostr.js'

const $ = id => document.getElementById(id)
const standalone = import.meta.env.VITE_MULTIPLAYER_STATIC
const preview = standalone && location.origin === 'http://127.0.0.1:5180'
const relay = import.meta.env.VITE_MULTIPLAYER_RELAY
const localLab = !standalone && Boolean(relay) && location.hostname === '127.0.0.1'
const relayUrl = localLab || preview ? relay + '/a' : null
const formatter = new Intl.NumberFormat('ru', { maximumFractionDigits: 2 })
const number = value => value == null ? '—' : formatter.format(value)
const pair = (a, b) => number(a) + ' / ' + number(b)
const lobbyHint = $('roomStatus').textContent
const waitingHint = $('duration').textContent
let searchTimer, roomTimer, displayedMetrics
let pageGeneration = 0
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

function showMessage(message, error = false) {
    $('roomMessage').hidden = !message
    $('roomMessage').classList.toggle('error', error)
    $('roomMessage').textContent = message || ''
}

function showMetrics(metrics) {
    if (metrics === displayedMetrics) return
    displayedMetrics = metrics
    if (!metrics) {
        for (const value of document.querySelectorAll('.readings b, #pairStats dd')) value.textContent = '—'
        $('duration').textContent = waitingHint
        return
    }

    const m = metrics
    const seconds = m.elapsedMs / 1000
    const kib = bytes => bytes == null ? null : bytes / 1024
    $('rtt').textContent = number(m.rttMs)
    $('sentHz').textContent = number(seconds ? m.sent / seconds : null)
    $('receivedHz').textContent = number(seconds ? m.received / seconds : null)
    $('routeType').textContent = m.route || '—'
    $('counts').textContent = pair(m.sent, m.received)
    $('losses').textContent = pair(m.missing, m.late)
    $('maxGap').textContent = number(m.maxGapMs)
    $('queue').textContent = number(m.peakBufferedBytes)
    $('skips').textContent = pair(m.skipped, m.throttled)
    $('payload').textContent = pair(kib(m.sentBytes), kib(m.receivedBytes))
    $('transport').textContent = pair(kib(m.transportSentBytes), kib(m.transportReceivedBytes))
    $('duration').textContent = `За ${number(seconds)} с · средние частоты · цель отправки ${m.hz} Гц`
}

function usesExternalRelay() {
    return !localLab && !(preview && $('localRelay').checked)
}

function selectedRelays() {
    if (!usesExternalRelay()) {
        const selected = $('localRelays').querySelectorAll('input:checked')
        if (!selected.length) throw new Error('Выберите хотя бы одно реле')
        return Array.from(selected, input => relay + input.value)
    }

    if (!preview && location.protocol !== 'https:') throw new Error('Откройте стенд по HTTPS')
    const addresses = $('relayAddress').value.split('\n').map(line => line.trim()).filter(Boolean)
    if (!addresses.length) throw new Error('Укажите хотя бы один адрес WSS')
    return addresses.map(externalRelay)
}

function createRelayReporter() {
    const operations = { search: 'поиск', subscribe: 'подписка', listing: 'объявление', signal: 'сигнал' }
    const rows = new Map()
    const report = document.createElement('div')
    $('relayStatus').replaceChildren(report)
    return ({ url, operation, ok }) => {
        if (!rows.has(url)) {
            const row = document.createElement('div')
            rows.set(url, row)
            report.append(row)
        }
        const row = rows.get(url)
        const result = operation === 'disconnect' ? 'связь потеряна' : `${operations[operation]} · ${ok ? 'успех' : 'ошибка'}`
        row.classList.toggle('error', !ok)
        row.textContent = `${url} · ${result}`
    }
}

function showLobby() {
    const external = usesExternalRelay()
    $('mode').textContent = external ? 'NOSTR · WEBRTC' : 'LOCAL · WEBRTC'
    $('roomTitle').textContent = external ? 'Внешний каталог Nostr' : 'Локальный каталог Nostr'
    $('roomStatus').textContent = external ? 'На обоих устройствах укажите одинаковые адреса WSS.' : lobbyHint
    $('preview').hidden = !preview
    $('localNotice').hidden = external
    $('localRelays').hidden = external
    $('external').hidden = !external
    $('host').textContent = external ? 'Опубликовать комнату' : 'Создать комнату'
    $('search').textContent = external ? 'Найти комнаты · чтение' : 'Найти комнаты'
}

function showRoom() {
    const state = room?.report()
    if (state?.role === 'closed' && !busy) {
        room = null
        showMessage('Соединение закрыто.')
        controls()
        return
    }

    clearTimeout(roomTimer)
    if (state?.connected) showMetrics(state.metrics)
    $('exchangeTitle').textContent = displayedMetrics && !state?.connected ? 'Итог последнего обмена' : 'Обмен по WebRTC'

    $('lobby').hidden = !!room
    $('session').hidden = !room
    if (!room) {
        showLobby()
        return
    }

    const host = state.role === 'host'
    const status = state.connected ? 'WebRTC подключён' : host ? 'Ожидание гостя' : 'Соединение с хостом'
    const catalog = state.catalogEnabled ? 'включён' : 'отключён'
    $('roomTitle').textContent = `${host ? 'Хост' : 'Гость'} · ${state.id.slice(0, 8)} · поколение ${state.generation}`
    $('roomStatus').textContent = `${status} · каталог ${catalog}`
    $('leave').textContent = host ? 'Закрыть комнату' : 'Выйти'
    $('leave').disabled = !!busy
    $('transfer').hidden = !host || !state.connected
    $('transfer').disabled = busy || !state.catalogEnabled
    $('catalog').textContent = state.catalogEnabled ? 'Отключить каталог' : 'Включить каталог'
    $('catalog').disabled = !!busy
    if (!document.hidden) roomTimer = setTimeout(showRoom, 1000)
}

async function enterRoom(listing) {
    const generation = pageGeneration
    const { hostLocalRoom, joinLocalRoom } = await import('./room.js')
    if (generation !== pageGeneration) return

    const options = { relayUrl: selectedRelays(), onRelay: createRelayReporter(), log, hz: Number($('hz').value) }
    if (usesExternalRelay()) options.stunUrl = $('stunAddress').value.trim() || undefined
    const opened = listing
        ? await joinLocalRoom({ ...options, listing })
        : await hostLocalRoom(options)
    if (generation !== pageGeneration) return opened.close()

    room = opened
    $('rooms').replaceChildren()
    showMetrics(null)
}

function roomButton(listing) {
    const button = document.createElement('button')
    const description = document.createElement('span')
    const time = new Date(listing.updated * 1000).toLocaleTimeString('ru')
    button.textContent = `Войти · ${listing.name} · ${listing.id.slice(0, 8)}`
    description.textContent = `${listing.occupancy} из ${listing.limit} · поколение ${listing.generation} · ${time}`
    button.append(description)
    button.onclick = () => runAction('Вход в комнату', () => enterRoom(listing), true)
    setTimeout(() => {
        if (!button.isConnected) return
        button.remove()
        if (!$('rooms').childElementCount && !busy) showMessage('Срок объявлений истёк. Повторите поиск.')
    }, listing.expires * 1000 - Date.now())
    return button
}

async function searchRooms() {
    const { listLocalRooms } = await import('./room.js')
    $('rooms').replaceChildren()
    const listings = await listLocalRooms(selectedRelays(), createRelayReporter())
    $('rooms').replaceChildren(...listings.map(roomButton))
    if (usesExternalRelay()) {
        return listings.length ? 'Выберите комнату для входа.' : 'Каталог ответил. Открытых комнат пока нет.'
    }

    searchTimer = setTimeout(() => {
        if (!document.hidden) requestSearch()
    }, 15000)
    return listings.length ? 'Выберите комнату. Обновление каждые 15 с.' : 'Открытых комнат пока нет. Повторим поиск через 15 с.'
}

function controls() {
    const locked = !!busy || !!lab || !!room
    for (const id of ['size','start','directory','compare','host','search','hz','localRelay','localRelays','relayAddress','stunAddress']) $(id).disabled = locked
    for (const button of $('rooms').querySelectorAll('button')) button.disabled = locked
    for (const id of ['stop','swap','cut','burst']) $(id).disabled = busy || !lab
    $('status').textContent = busy || (lab ? 'Обмен идёт' : room ? 'Опыт в двух вкладках' : 'Ожидание запуска')
    if (localLab) refresh()
    showRoom()
}

async function runAction(title, perform, live) {
    if (busy) return
    busy = title
    clearTimeout(searchTimer)
    searchTimer = null
    if (live) showMessage(title + '…')
    controls()
    log(title)
    try {
        const message = await perform()
        if (live) showMessage(message)
    } catch (error) {
        const message = error.message || String(error)
        log(message, true)
        if (live) showMessage(message, true)
        else stop()
    } finally {
        busy = null
        controls()
    }
}

function action(id, title, perform) {
    $(id).onclick = () => runAction(title, perform, false)
}

function roomAction(id, title, perform) {
    $(id).onclick = () => runAction(title, perform, true)
}

function requestSearch() {
    return runAction('Поиск комнат', searchRooms, true)
}

function stop() {
    lab?.close()
    network?.close()
    lab = network = null
}

function configureLocalExperiments() {
    action('start', 'Установка соединений', async () => {
        const size = Number($('size').value)
        network = await openSignalNetwork({ size, relayUrl })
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
    action('compare', 'Сравнение с Trystero', async () => {
        const { runTrystero } = await import('./trystero.js')
        await runTrystero(log)
    })
    $('loss').oninput = () => {
        $('percent').textContent = $('loss').value + '%'
        lab?.setLoss(Number($('loss').value))
    }
    $('size').onchange = refresh
    setInterval(() => { if (lab && !document.hidden) refresh() }, 300)
    log('Запустите WebRTC или выберите отдельный опыт с каталогом или Trystero.')
}

function clearSearch() {
    clearTimeout(searchTimer)
    searchTimer = null
    $('rooms').replaceChildren()
    $('relayStatus').replaceChildren()
    showMessage('')
}

function configureManualLab() {
    $('localRelays').onchange = clearSearch
    if (!localLab) {
        document.body.classList.add('standalone')
        $('localRelay').onchange = () => {
            clearSearch()
            showLobby()
        }
        $('relayAddress').oninput = clearSearch
        log('Выберите создание комнаты или поиск в каталоге.')
    } else configureLocalExperiments()

    roomAction('host', 'Публикация комнаты', () => enterRoom())
    $('search').onclick = requestSearch
    roomAction('catalog', 'Изменение подключения к каталогу', async () => {
        await room.setCatalogEnabled(!room.report().catalogEnabled)
    })
    roomAction('transfer', 'Передача комнаты гостю', async () => {
        await room.transfer()
        room = null
        return 'Комната передана. Найдите её в каталоге и войдите как гость.'
    })
    roomAction('leave', 'Выход из комнаты', async () => {
        await room.close()
        room = null
        return 'Вы вышли из комнаты.'
    })
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
            clearTimeout(searchTimer)
            clearTimeout(roomTimer)
        } else if (room) showRoom()
        else if (searchTimer && !busy && !lab) requestSearch()
    })
    window.addEventListener('pagehide', () => {
        pageGeneration++
        clearTimeout(roomTimer)
        clearTimeout(searchTimer)
        stop()
        Promise.resolve(room?.close()).catch(() => {})
        room = null
    })
    window.addEventListener('pageshow', controls)
    controls()
}

if (!standalone) {
    for (const link of document.querySelectorAll('.stunCheck')) link.hidden = false
}

const checkSide = new URLSearchParams(location.search).get('check')
if (checkSide !== null) {
    $('check').hidden = false
    configurePhoneCheck(checkSide, relayUrl)
} else configureManualLab()
