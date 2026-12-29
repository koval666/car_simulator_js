import { canStartRooms, networkTrack, roomCapacity } from '../multiplayer/availability'
import type { RoomSession } from '../multiplayer/roomSession'
import { activePromo, selectedVehicle } from '../vehicle/catalog'
import { driverProfile } from '../storage/driver'
import { trackPosition, venueName } from '../ui/tracks/trackMenu'
import { recordGameEvent } from './analytics'
import type { Session } from './session'

export function setupPromoRoom(session: Session,
    releaseEntryMaterials: () => void,
    attach: (room: RoomSession) => void) {
    if (!activePromo) return { prepare() {}, start() {}, cancel() {} }

    const { track, vehicleId } = activePromo
    const status = document.getElementById('promo-status')!
    const message = status.querySelector('span')!
    const retry = document.querySelector<HTMLButtonElement>('#promo-retry')!
    let attempt: AbortController | undefined
    let generation: number | undefined

    function prepare() {
        if (!canStartRooms() || typeof RTCPeerConnection === 'undefined') return
        try {
            // Первый конструктор WebRTC в Chrome может прервать опрос ввода больше чем на секунду.
            new RTCPeerConnection({ iceServers: [] }).close()
        } catch {
            return
        }
    }

    function cancel() {
        if (generation !== undefined) releaseEntryMaterials()
        generation = undefined
        attempt?.abort()
        status.hidden = true
    }

    function available() {
        return generation === session.generation && session.mode.kind === 'drive' && !session.multiplayer
            && (session.canLaunch || session.starting) && session.track?.entry.slug === track
            && selectedVehicle.id === vehicleId
    }

    async function connect() {
        if (attempt || !available()) return
        const controller = attempt = new AbortController()
        const { signal } = controller
        const started = performance.now()
        const attempts = {}
        status.hidden = false
        retry.hidden = true
        message.textContent = 'Ищем комнату…'

        function finish(result: 'cancelled' | 'error' | 'admitted') {
            attempt = undefined
            status.hidden = result !== 'error'
            if (result === 'error') {
                releaseEntryMaterials()
                message.textContent = 'Вы едете без сети'
                retry.hidden = false
            }
            recordGameEvent('room_entry', {
                action: 'promo', track, vehicleId, stage: 'connection', result,
                ...attempts,
                ms: Math.round(performance.now() - started)
            })
        }

        signal.addEventListener('abort', () => finish('cancelled'), { once: true })
        let room: RoomSession
        try {
            if (!canStartRooms() || !networkTrack(track)) return finish('error')
            const { findOrCreateRoom } = await import('../multiplayer/roomSession')
            signal.throwIfAborted()
            if (!available()) return cancel()
            const name = venueName(trackPosition(track)) + ' ' + Math.floor(100 + Math.random() * 900)
            const settings = { name, vehicleId, track, limit: roomCapacity(track) }
            room = await findOrCreateRoom(settings, signal, session.track?.start.pitStarts.length, action => {
                if (!signal.aborted) message.textContent = action === 'create' ? 'Создаём комнату…' : 'Подключаемся…'
            }, attempts)
        } catch {
            if (signal.aborted) return
            if (!available()) return cancel()
            return finish('error')
        }
        if (signal.aborted || !available()) {
            if (!signal.aborted) cancel()
            void room.close()
            return
        }
        if (!driverProfile.nickname) {
            const nickname = 'Пилот ' + Math.floor(1000 + Math.random() * 9000)
            room.setDriverProfile({ ...driverProfile, nickname })
        }
        finish('admitted')
        generation = undefined
        attach(room)
    }

    retry.onclick = () => {
        retry.blur()
        void connect()
    }
    window.addEventListener('pagehide', cancel)

    function start() {
        generation = session.generation
        void connect()
    }

    return { prepare, start, cancel }
}
