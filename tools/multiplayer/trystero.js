export { joinRoom } from 'trystero'

const relayUrl = import.meta.env.VITE_MULTIPLAYER_RELAY + '/trystero'

function loadPeer(frame) {
    // Trystero допускает только один вход в комнату на экземпляр модуля.
    return new Promise((resolve, reject) => {
        frame.hidden = true
        frame.onload = () => {
            if (frame.contentWindow.joinRoom) resolve({ joinRoom: frame.contentWindow.joinRoom })
            else reject(new Error('Не удалось загрузить Trystero'))
        }
        frame.srcdoc = `<script type="module">
            import { joinRoom } from "${import.meta.url}"
            window.joinRoom = joinRoom
        </script>`
        document.body.append(frame)
    })
}

async function join(peer, roomId, passive) {
    const room = peer.joinRoom({
        appId: 'yaGonka-Lab',
        identity: 'none',
        passive,
        relayConfig: { urls: [relayUrl] },
        rtcConfig: { iceServers: [] }
    }, roomId)
    peer.room = room
    peer.passive = passive
    peer.control = room.makeAction('control', { kind: 'request' })
    peer.control.onRequest(message => message)
    peer.id = (await room.getSelf()).peerId
}

function connection(peer, other) {
    return peer.room.getPeers()[other.id]?.connection
}

async function waitFor(condition, failure) {
    const deadline = performance.now() + 15000
    while (!condition()) {
        if (performance.now() >= deadline) throw new Error(failure)
        await new Promise(resolve => setTimeout(resolve, 50))
    }
}

async function observeTopology(peers, log) {
    const edges = new Set()
    await waitFor(() => {
        edges.clear()
        for (const [index, peer] of peers.entries()) {
            const neighbors = peers.filter(other => other !== peer && !(other.passive && peer.passive))
            if (Object.keys(peer.room.getPeers()).length !== neighbors.length) return false
            for (const other of neighbors) {
                if (connection(peer, other)?.connectionState !== 'connected') return false
                const target = peers.indexOf(other)
                if (index < target) edges.add(`${index + 1}–${target + 1}`)
            }
        }
        return true
    }, 'Trystero не восстановил ожидаемые связи за 15 с')

    log(`Trystero · ${edges.size} соединений · ${[...edges].join(', ')}`)
}

async function sendBothWays(host, driver, log) {
    // Входящий datachannel на стороне ответчика заменяет встроенный канал Trystero.
    const options = { negotiated: true, id: 42, ordered: false, maxRetransmits: 0 }
    const sender = connection(driver, host).createDataChannel('snapshots', options)
    const receiver = connection(host, driver).createDataChannel('snapshots', options)
    await waitFor(() => sender.readyState === 'open' && receiver.readyState === 'open',
        'Не открылся канал снимков Trystero')

    const snapshots = new Set()
    receiver.onmessage = event => snapshots.add(event.data)
    for (let i = 0; i < 16; i++) sender.send(String(i))

    const response = await driver.control.request('состав', { target: host.id, timeoutMs: 3000 })
    if (response !== 'состав') throw new Error('Trystero не подтвердил состав')
    await new Promise(resolve => setTimeout(resolve, 250))
    log(`Trystero · 4 → 1 · состав подтверждён, снимков за окно приёма ${snapshots.size}/16`)
}

export async function runTrystero(log) {
    const roomId = crypto.randomUUID()
    const frames = Array.from({ length: 5 }, () => document.createElement('iframe'))
    let peers
    try {
        peers = await Promise.all(frames.map(loadPeer))
        const [host, , reserve, driver] = peers
        await Promise.all(peers.map((peer, i) => join(peer, roomId, i >= 3)))
        await observeTopology(peers, log)
        await sendBothWays(host, driver, log)

        const before = connection(driver, host)
        const started = performance.now()
        await Promise.all([reserve.room.leave(), driver.room.leave()])
        await Promise.all([join(reserve, roomId, true), join(driver, roomId, false)])
        await observeTopology(peers, log)

        const duration = Math.round(performance.now() - started)
        const preserved = before === connection(driver, host) && before.connectionState === 'connected'
        log(`Trystero · смена резерва 3 → 4 через повторный вход за ${duration} мс. Связь 4–1 ${preserved ? 'сохранена' : 'пересоздана'}`)
        await sendBothWays(host, driver, log)
    } finally {
        if (peers) await Promise.allSettled(peers.map(peer => peer.room?.leave()))
        for (const frame of frames) frame.remove()
    }
}
