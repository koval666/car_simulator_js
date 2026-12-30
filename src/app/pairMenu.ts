import { canStartPair, createGroupInvitation, createPairInvitation, invitedGroup, invitedPair, networkTrack } from '../multiplayer/availability'
import { setupDriverButton, withNickname } from '../ui/driverDialog'
import { selectedVehicle, vehicleTitle } from '../vehicle/catalog'
import { createTrackDayPanel } from '../ui/trackDayPanel'
import { turnConfirmationHint } from '../ui/turnstile'
import { addTrackOptions, trackPosition } from '../ui/tracks/trackMenu'
import type { PairTrack } from '../multiplayer/types'
import type { GroupStats } from '../multiplayer/groupTypes'
import type { RoomSession } from '../multiplayer/roomSession'
import type { Display, Multiplayer } from '../simulation/simulationProtocol'
import type { SimulationClient } from './simulationClient'
import type { Session } from './session'
import { currentDrive } from './analytics'
import { createRoomInactivity } from './roomInactivity'

function roomRoute(stats: GroupStats) {
    if (stats.recovering) return 'Ищем связь…'
    if (stats.via !== undefined) return 'Через №' + (stats.via + 1)
    return stats.connected ? 'Напрямую' : 'Подключение…'
}

function roomDiagnostics(stats: GroupStats, isHost: boolean, hasWarning: boolean) {
    const { rxBytesPerSecond, txBytesPerSecond, controlLossPct, rttMs } = stats
    const route = isHost ? 'Хост' : stats.recovering && hasWarning ? 'Гость' : roomRoute(stats)
    const ping = rttMs === null ? '' : (isHost ? ': макс. ' : ': ') + Math.round(rttMs) + ' мс'
    const lines = [route + ping]
    if (rxBytesPerSecond != null && txBytesPerSecond != null) {
        const rate = (bytes: number) => (bytes * 8 / 1_000_000).toFixed(2)
        lines.push('↓' + rate(rxBytesPerSecond) + ' ↑' + rate(txBytesPerSecond) + ' Мбит/с')
    }
    if (controlLossPct != null) lines.push('Пробы без ответа ' + Math.round(controlLossPct) + '%')
    return lines.join('\n')
}

function invitationRow(name: string) {
    const link = document.querySelector<HTMLInputElement>('#' + name + '-link')!
    const copy = document.querySelector<HTMLButtonElement>('#' + name + '-copy')!
    link.onclick = () => link.select()
    copy.onclick = async () => {
        const url = link.value
        try {
            await navigator.clipboard.writeText(url)
            if (link.value === url) copy.textContent = 'Ссылка скопирована'
        } catch {
            if (link.value !== url) return
            link.select()
            copy.textContent = 'Скопируйте ссылку'
        }
    }
    return {
        set hidden(value: boolean) { link.parentElement!.hidden = value },
        show(url: string, label: string) {
            link.value = url
            copy.textContent = label
        }
    }
}

function opponentStatus(pair: NonNullable<Display['pair']>) {
    const state = !pair.remote ? 'Ждём соперника' : pair.ghost ? 'Призрак' : 'В заезде'
    const gap = pair.gap?.toFixed(1)
    const distance = gap === undefined ? '' : ': ' + (gap === '-0.0' ? '0.0' : gap) + ' м'
    const contacts = pair.contacts ? ': Касания ' + pair.contacts : ''
    return state + distance + contacts
}

export function setupMultiplayerMenu(client: SimulationClient,
    session: Session,
    launch: (multiplayer: Multiplayer, track: PairTrack) => void,
    endDrive: () => void,
    displayIdleWarning: (seconds: number | undefined) => void) {
    setupDriverButton('pair-driver')
    const pairButton = document.querySelector<HTMLButtonElement>('#pair-open')!
    const groupButton = document.querySelector<HTMLButtonElement>('#group-open')!
    const menu = document.querySelector<HTMLDialogElement>('#pair-menu')!
    const heading = menu.querySelector('h2')!
    const notice = document.getElementById('pair-notice')!
    const hud = document.getElementById('pair-status')!
    const summary = document.getElementById('multiplayer-summary')!
    const participants = document.getElementById('participant-count')!
    const latency = document.getElementById('network-latency')!
    const joinHint = document.getElementById('room-join-hint')!
    const trackDay = createTrackDayPanel()
    const enter = document.querySelector<HTMLButtonElement>('#pair-enter')!
    const leave = document.querySelector<HTMLButtonElement>('#pair-leave')!
    const leaving = document.querySelector<HTMLDialogElement>('#room-leaving')!
    const route = document.querySelector<HTMLSelectElement>('#pair-track')!
    addTrackOptions(route)
    const details = document.getElementById('pair-details')!
    const second = invitationRow('pair')
    const third = invitationRow('group')
    let group = false
    let track: PairTrack = 'kazan'
    let driver: Multiplayer
    let room = ''
    let nextUpdate = 0
    let roomWarning = ''
    let connectionStatus = ''
    let inactivity: ReturnType<typeof createRoomInactivity> | undefined

    function recordActivity() {
        inactivity?.recordActivity()
    }

    function checkInactivity() {
        inactivity?.check()
    }

    document.addEventListener('visibilitychange', checkInactivity)
    window.addEventListener('pageshow', checkInactivity)

    function selectTrack() {
        const { hash } = window.location
        const groupGuest = group ? invitedGroup(hash) : undefined
        const guest = group ? groupGuest : invitedPair(hash)
        track = guest?.track ?? route.value
        route.value = track
        route.disabled = !!guest
        heading.textContent = group ? 'Заезд втроём' : 'Заезд вдвоём'
        const position = trackPosition(track)
        if (position === 'parking') details.textContent = 'Площадка 120 × 120 м. Интервал на старте 12 м.'
        else if (track === 'bridge') details.textContent = group
            ? '610 м. №1 и №3 стартуют под мостом, №2 на верхней дороге.'
            : '610 м. Хост стартует под мостом, гость на верхней дороге.'
        else if (networkTrack(track)?.pitCount !== undefined) details.textContent = position.length + ' м. Старт из питов.'
        else details.textContent = position.length + ' м. Старт на прямой с интервалом 12 м.'
        second.hidden = !!guest
        third.hidden = !group || !!guest
        enter.textContent = guest ? 'Присоединиться' : 'На трассу'

        if (guest) {
            room = guest.room
            driver = groupGuest ? { slot: groupGuest.slot } : { role: 'guest' }
            const number = groupGuest ? groupGuest.slot + 1 : 2
            notice.textContent = `Вас пригласили в заезд. Вы за рулём ${vehicleTitle(selectedVehicle)} №${number}.`
        } else if (group) {
            driver = { slot: 0 }
            const invitation = createGroupInvitation(track)
            room = invitation.room
            second.show(invitation.urls[0], 'Копировать для №2')
            third.show(invitation.urls[1], 'Копировать для №3')
            notice.textContent = 'Вы за рулём №1. Отправьте каждому водителю его ссылку и выезжайте на трассу.'
        } else {
            driver = { role: 'host' }
            const invitation = createPairInvitation(track)
            room = invitation.room
            second.show(invitation.url, 'Скопировать ссылку')
            notice.textContent = 'Передайте ссылку второму водителю и выезжайте на трассу.'
        }
    }

    function open(three: boolean) {
        if (!session.canLaunch || menu.open) return
        withNickname(() => {
            if (!session.canLaunch) return
            group = three
            selectTrack()
            menu.showModal()
        })
    }

    route.onchange = selectTrack
    pairButton.onclick = () => open(false)
    groupButton.onclick = () => open(true)
    enter.onclick = () => {
        menu.close()
        launch(driver, track)
    }
    leaving.oncancel = event => event.preventDefault()
    leave.onclick = () => {
        if (session.multiplayer && session.canLaunch && !leaving.open) void leaveMultiplayer()
    }

    function tryLeaveInactiveRoom(admitted: RoomSession) {
        if (client.room !== admitted.room || !session.inRoom || leaving.open) return false
        if (!session.canLaunch) {
            document.querySelector<HTMLDialogElement>('#replace[open], #vehicle-confirm[open]')?.close('cancel')
            return false
        }
        if (!admitted.tryCloseIfAlone()) return false

        for (const dialog of document.querySelectorAll<HTMLDialogElement>('dialog[open]:not(#start-screen)')) {
            dialog.close('cancel')
        }
        void leaveMultiplayer()
        return true
    }

    async function leaveMultiplayer() {
        const generation = session.generation
        if (client.room) leaving.showModal()
        await client.stopNetwork()
        leaving.close()
        if (session.failed || session.generation !== generation) return
        resetMultiplayer()
        endDrive()
    }

    function resetMultiplayer() {
        inactivity = undefined
        clearStatus()
        trackDay.start()
        leave.hidden = true
    }

    function refreshVehicle() {
        resetMultiplayer()
        addTrackOptions(route, networkTrack(route.value) ? route.value : 'kazan')
    }

    function enable() {
        if (!canStartPair()) return
        pairButton.hidden = groupButton.hidden = false
        const { hash } = window.location
        if (invitedGroup(hash)) open(true)
        else if (invitedPair(hash)) open(false)
    }

    function clearStatus() {
        hud.hidden = summary.hidden = true
        hud.textContent = ''
        joinHint.hidden = true
        joinHint.textContent = ''
    }

    function ready(fromMenu: boolean, admitted?: RoomSession) {
        const multiplayer = session.multiplayer
        if (fromMenu || !multiplayer) trackDay.start(session.timedTrack ? admitted?.room.name : undefined)
        leave.hidden = !multiplayer
        clearStatus()
        if (!multiplayer) {
            inactivity = undefined
            void client.stopNetwork()
            return
        }
        if (!fromMenu) return
        const { location, history } = window
        if (invitedPair(location.hash) || invitedGroup(location.hash)) {
            history.replaceState(history.state, '', location.pathname + location.search)
        }
        roomWarning = ''
        connectionStatus = ''
        nextUpdate = 0
        if (admitted) {
            leave.textContent = 'Выйти из комнаты'
            client.bindRoom(admitted, message => {
                roomWarning = message
                nextUpdate = 0
            })
            inactivity = createRoomInactivity(displayIdleWarning, () => tryLeaveInactiveRoom(admitted))
            admitted.monitorInactivity(inactivity)
            return
        }
        inactivity = undefined
        leave.textContent = 'slot' in multiplayer ? 'Выйти из группы' : 'Выйти из пары'
        connectionStatus = 'Подключение…'
        client.startNetwork({ ...multiplayer, room, track }, message => {
            connectionStatus = message
            nextUpdate = 0
        })
    }

    function update(time: number, frame: Display, engineering: boolean) {
        if (!session.multiplayer || time < nextUpdate) return
        nextUpdate = time + 250
        const stats = client.networkStats()
        const room = client.room
        const connected = stats && (room || stats.connected)
        const warning = roomWarning || turnConfirmationHint()
        const hint = warning || room?.joinHint || (connected ? '' : connectionStatus)
        if (joinHint.textContent !== hint) joinHint.textContent = hint
        joinHint.classList.toggle('room-warning', !!warning)
        joinHint.hidden = !hint
        summary.hidden = !connected
        hud.hidden = !engineering || !connected
        if (!connected) return

        const count = room?.slots.length ?? ('peers' in stats ? stats.peers + 1 : 2)
        if (room && frame.group && 'host' in stats) currentDrive?.observeRoom(room.slots, stats, frame.group)
        if (participants.textContent !== String(count)) participants.textContent = String(count)
        const delay = stats.rttMs === null ? '—' : Math.round(stats.rttMs / 2) + ' мс'
        const isHost = !!room && 'slot' in session.multiplayer && room.host === session.multiplayer.slot
        summary.classList.toggle('host', isHost)
        const label = isHost ? (stats.rttMs === null ? 'Хост: —' : 'Хост: макс. ' + delay) : delay
        if (latency.textContent !== label) latency.textContent = label
        const view = room && session.timedTrack && client.trackDay()
        const clock = view ? trackDay.update(view) + ': ' : ''
        if (!engineering) return

        if (frame.pair) {
            const nickname = client.opponentProfile(session.pairOpponentSlot)?.nickname
            const ping = stats.rttMs === null ? '—' : Math.round(stats.rttMs) + ' мс'
            hud.textContent = (nickname ? nickname + ': ' : '') + opponentStatus(frame.pair) + ': ' + ping
        } else if (frame.group && 'slot' in session.multiplayer && 'host' in stats) {
            const local = 'Вы №' + (session.multiplayer.slot + 1) + ': Хост №' + ((room?.host ?? frame.group.host) + 1)
            const lines = [local, roomDiagnostics(stats, stats.host === session.multiplayer.slot, !!roomWarning)]
            if (room) lines.unshift(clock + count + '/' + room.limit + ': ' + room.name)
            const opponents = room
                ? frame.group.opponents.filter(item => room.slots.includes(item.slot))
                : frame.group.opponents
            if (opponents.length > 2) {
                opponents.sort((a, b) => (a.gap ?? Infinity) - (b.gap ?? Infinity))
                opponents.length = 2
            }
            for (const item of opponents) {
                const nickname = client.opponentProfile(item.slot)?.nickname
                const number = '№' + (item.slot + 1)
                lines.push(number + (nickname ? ' ' + nickname : '') + ': ' + opponentStatus(item))
            }
            hud.textContent = lines.join('\n')
        }
    }

    return { enable, ready, update, refreshVehicle, recordActivity }
}
