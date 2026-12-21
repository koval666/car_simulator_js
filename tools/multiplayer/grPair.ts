import { coupe } from '../../src/vehicle/coupe'
import { startGrChannel } from './grChannel'
import type { DriveCar, DriveCommand, DriveFrame, DriveOutput } from './grDriveTypes'

const get = (id: string) => document.getElementById(id)!
const params = new URLSearchParams(location.search)
const host = params.get('role') !== 'guest'
const room = params.get('room') || crypto.randomUUID()
const hz = params.get('hz') === '30' ? 30 : 60
const frequency = get('hz') as HTMLSelectElement
const guest = get('guest') as HTMLAnchorElement
const canvas = get('road') as HTMLCanvasElement
const ctx = canvas.getContext('2d')!
const worker = new Worker(new URL('./grDriveWorker.ts', import.meta.url), { type: 'module' })
const buttons = [...document.querySelectorAll<HTMLButtonElement>('button[data-action]')]
const keys = new Map([
    ['KeyW', 'gas'], ['ArrowUp', 'gas'], ['KeyS', 'brake'], ['ArrowDown', 'brake'],
    ['KeyA', 'left'], ['ArrowLeft', 'left'], ['KeyD', 'right'], ['ArrowRight', 'right']
])
const held = new Map<string | number, string>()
const run = get('run') as HTMLButtonElement
let runStarted: number | undefined
let connected = false
let paused = false
let frame: DriveFrame | undefined

function send(command: DriveCommand) {
    worker.postMessage(command)
}

function status(message: string) {
    get('status').textContent = message
    log(message)
}

function log(message: string) {
    const previous = get('log').textContent!.split('\n').slice(0, 79)
    get('log').textContent = [new Date().toLocaleTimeString() + ' ' + message, ...previous].join('\n')
}

function linked(offsetMs: number) {
    connected = true
    send({ type: 'link', connected: true, offsetMs })
    guest.hidden = true
    frequency.disabled = true
}

const channel = startGrChannel({
    role: host ? 'host' : 'guest',
    room,
    onStatus: status,
    onReady: linked,
    onClock: linked,
    onSnapshot: snapshot => send({ type: 'snapshot', snapshot }),
    onEvent: event => send({ type: 'event', event }),
    onClose(reason) {
        connected = false
        release()
        send({ type: 'link', connected: false, offsetMs: 0 })
        guest.hidden = true
        get('again').hidden = false
        status(reason)
    }
})

function toggleRun() {
    if (runStarted !== undefined) {
        release()
        return
    }
    if (!connected || paused || document.hidden || frame?.stopped || held.size) return
    runStarted = performance.now()
    updateInput()
}

function updateInput() {
    const actions = new Set(held.values())
    if (actions.size) runStarted = undefined
    if (runStarted !== undefined) {
        const elapsed = performance.now() - runStarted
        if (elapsed < (host ? 1200 : 4200)) actions.add('gas')
        else if (host && elapsed < 2400) actions.add('brake')
        else runStarted = undefined
    }
    run.hidden = !connected
    run.disabled = paused || !frame || frame.stopped || held.size > 0
    const label = runStarted === undefined ? (host ? 'Разгон A' : 'Разгон B')
        : actions.has('gas') ? 'Газ · отменить' : 'Тормоз · отменить'
    if (run.textContent !== label) run.textContent = label
    for (const button of buttons) button.classList.toggle('held', actions.has(button.dataset.action!))
    send({
        type: 'input',
        time: performance.timeOrigin + performance.now(),
        active: !document.hidden,
        throttle: Number(actions.has('gas')),
        brake: Number(paused || actions.has('brake')),
        steer: Number(actions.has('right')) - Number(actions.has('left'))
    })
}

function release() {
    runStarted = undefined
    held.clear()
    updateInput()
}

function pause(value: boolean) {
    paused = value
    get('pause').textContent = paused ? 'Продолжить' : 'Пауза'
    for (const button of buttons) button.disabled = paused
    release()
    if (!paused && frame?.stopped) send({ type: 'resume' })
}

function reset() {
    release()
    send({ type: 'reset' })
}

function bindControls() {
    run.onclick = toggleRun
    get('pause').onclick = () => pause(!paused)
    get('reset').onclick = reset
    for (const button of buttons) {
        button.onpointerdown = event => {
            if (paused || event.button !== 0) return
            button.setPointerCapture(event.pointerId)
            held.set(event.pointerId, button.dataset.action!)
            updateInput()
        }
        button.onlostpointercapture = event => {
            if (held.delete(event.pointerId)) updateInput()
        }
        button.oncontextmenu = event => event.preventDefault()
    }
    window.addEventListener('keydown', event => {
        if (event.ctrlKey || event.altKey || event.metaKey || event.target === frequency) return
        const action = keys.get(event.code)
        if (action) event.preventDefault()
        if (event.repeat) return
        if (event.code === 'KeyP') pause(!paused)
        if (event.code === 'KeyR') reset()
        if (action && !paused) {
            held.set(event.code, action)
            updateInput()
        }
    })
    window.addEventListener('keyup', event => {
        if (held.delete(event.code)) updateInput()
    })
    window.addEventListener('blur', release)
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) pause(true)
        else {
            release()
            if (frame) showFrame(frame)
        }
    })
}

function drawCar(car: DriveCar, isHost: boolean) {
    ctx.save()
    ctx.translate(car.x, car.z)
    ctx.rotate(-car.yaw)
    ctx.globalAlpha = car.alpha
    ctx.fillStyle = isHost ? '#c3ff56' : '#65d7fc'
    ctx.beginPath()
    ctx.roundRect(-coupe.width / 2, -coupe.length / 2, coupe.width, coupe.length, [.35, .35, .18, .18])
    ctx.fill()
    ctx.fillStyle = '#101820'
    ctx.fillRect(-.72, -1.15, 1.44, .65)
    ctx.fillRect(-.7, .65, 1.4, .63)
    ctx.textAlign = 'center'
    ctx.font = 'bold .83px sans-serif'
    ctx.fillText(isHost ? 'A' : 'B', 0, .37)
    for (const x of [-.76, .27]) {
        ctx.fillStyle = '#fff'
        ctx.fillRect(x, -2, .49, .19)
        ctx.fillStyle = '#f54949'
        ctx.fillRect(x, 1.82, .49, .21)
    }
    ctx.restore()
}

function drawRoad(x: number, z: number, width: number, height: number) {
    const top = z - height / 2
    const left = x - width / 2
    ctx.fillStyle = '#26333e'
    ctx.fillRect(-6, top, 12, height)
    ctx.fillStyle = '#72818a'
    for (const edge of [-6, 6]) ctx.fillRect(edge - .06, top, .12, height)
    ctx.font = 'bold .75px sans-serif'
    for (let row = Math.floor(top / 5) * 5; row < top + height; row += 5) {
        ctx.fillStyle = '#364550'
        ctx.fillRect(left, row, width, .04)
        for (let col = Math.floor(left / 5) * 5; col < left + width; col += 5) {
            ctx.fillRect(col, row, .04, 5)
        }
        ctx.fillStyle = '#92a2ac'
        for (const lane of [-2, 2]) ctx.fillRect(lane - .055, row, .11, 2)
        if (row % 10 === 0) {
            ctx.fillText(-row + ' м', 6.5, row)
            for (const edge of [-6, 6]) ctx.fillRect(edge - .16, row, .32, 5)
        }
    }
}

function draw({ local, remote }: DriveFrame) {
    const width = canvas.clientWidth
    const height = canvas.clientHeight
    if (!width || !height) return
    const ratio = Math.min(devicePixelRatio, 2)
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
        canvas.width = Math.round(width * ratio)
        canvas.height = Math.round(height * ratio)
    }
    ctx.resetTransform()
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    const dx = (remote?.x ?? local.x) - local.x
    const dz = (remote?.z ?? local.z) - local.z
    const scale = Math.max(Math.min(width, height) / 38,
        Math.min(width / (Math.abs(dx) + 15), height / Math.max(18, Math.abs(dz) + 11)))
    const x = local.x + Math.max(-width / 4, Math.min(width / 4, dx * scale / 2)) / scale
    const z = local.z + Math.max(-height / 4, Math.min(height / 4, dz * scale / 2)) / scale
    ctx.translate(canvas.width / 2, canvas.height / 2)
    ctx.scale(scale * ratio, scale * ratio)
    ctx.translate(-x, -z)
    drawRoad(x, z, width / scale, height / scale)
    if (remote) drawCar(remote, !host)
    drawCar(local, host)
}

function showCar(id: string, car: DriveCar | null) {
    get(id).textContent = !car ? '—' : car.ghost ? 'Призрак' : 'В заезде'
}

function showFrame(data: DriveFrame) {
    if (data.stopped && !frame?.stopped) pause(true)
    frame = data
    if (document.hidden) return
    draw(data)
    get('speed').textContent = String(Math.round(data.speed))
    get('gear').textContent = data.gear < 0 ? 'R' : String(data.gear || 'N')
    get('rpm').textContent = Math.round(data.rpm) + ' об/мин'
    showCar('host', host ? data.local : data.remote)
    showCar('rival', host ? data.remote : data.local)
    get('distance').textContent = data.remote ? 'Зазор ' + data.gap.toFixed(2) + ' м' : ''
    get('event').textContent = data.stopped ? 'Остановка' : paused ? 'Автотормоз' : 'Удары · ' + data.contacts
}

function showStats() {
    const { rttMs, txHz, rxHz, dropped, bytes } = channel.stats()
    const age = frame && frame.age >= 0 ? Math.round(frame.age) : '—'
    get('stats').textContent = [
        'RTT ' + (rttMs?.toFixed(1) ?? '—') + ' мс',
        'Снимок ' + age + ' мс',
        '↑ ' + Math.round(txHz) + ' ↓ ' + Math.round(rxHz) + ' Гц',
        bytes + ' Б',
        'Пропуски ' + dropped,
        'Шаг ' + (frame?.step ?? 0),
        'Отставание ' + Math.round(frame?.lag ?? 0) + ' мс'
    ].join(' · ')
}

function start() {
    get('driver').textContent = host ? 'A · Хост' : 'B · Гость'
    get('driver').className = host ? 'host' : 'guest'
    document.title = get('driver').textContent + ' · GR86'
    frequency.value = String(hz)
    frequency.disabled = !host
    frequency.onchange = () => location.search = '?hz=' + frequency.value
    guest.hidden = !host
    guest.href = '?' + new URLSearchParams({ room, role: 'guest', hz: String(hz) })
    guest.onclick = event => {
        event.preventDefault()
        window.open(guest.href, '_blank', 'popup,noopener,width=650,height=810')
    }
    worker.onmessage = ({ data }: MessageEvent<DriveOutput>) => {
        switch (data.type) {
            case 'frame': showFrame(data); break
            case 'log': log(data.text); break
            case 'snapshot': channel.sendSnapshot(data.snapshot); break
            case 'event': channel.sendEvent(data.event); break
        }
    }
    worker.onerror = event => status('Ошибка физики · ' + event.message)
    bindControls()
    send({ type: 'start', host, hz })
    updateInput()
    const inputTimer = setInterval(() => {
        if (!document.hidden) updateInput()
    }, 40)
    const statsTimer = setInterval(showStats, 300)
    window.addEventListener('pagehide', () => {
        release()
        clearInterval(inputTimer)
        clearInterval(statsTimer)
        worker.terminate()
        channel.close()
    })
    window.addEventListener('pageshow', event => {
        if (event.persisted) location.reload()
    })
}

start()
