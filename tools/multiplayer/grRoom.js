import { botProfiles, isPaintId, validNickname } from '../../src/profile'
import { networkTrack } from '../../src/multiplayer/availability'
import { validBotState } from '../../src/multiplayer/botDrive'
import { assignBots } from './grRoomBots.js'
import { createCouncil } from './grRoomCouncil.js'
import { assignPits } from './grRoomPits.js'
import { RoomFeed } from './grRoomFeed.js'
import { LinkQuality, RoomPerformance, validPerformance } from './grRoomQuality.js'
import { createTunnel, readRelayMessage } from './grRoomRelay.js'
import { reserveCount, RoomRoutes } from './grRoomRoutes.js'
import { botFadeMs } from '../../src/multiplayer/groupTypes'
import { groupStats } from '../../src/multiplayer/groupSession'
import { IceMetrics } from '../../src/multiplayer/iceMetrics'
import { maximumTransfers, readSuccessor, stateDigest, transferRoom } from './directory.js'
import { driveSettings, lookupRoom, openCatalog, relayReporter } from './grCatalog.js'
import { ChannelTraffic } from './grChannel'
import { startGroupChannel } from './grGroupPacket'
import { nowSeconds } from './nostr.js'
import { createEndpoint } from './rtcLink.js'
import { createTrackDay } from './grTrackDay.js'
import { isTurnEnabled } from './turnAccess.js'

export { listRooms } from './grCatalog.js'

const joinHintDuration = 15000
const localNetworkHint = 'Если вы играете в одной сети Wi-Fi, на Android 17 и новее проверьте разрешение. '
    + 'Настройки → Приложения → Chrome → Разрешения → Устройства поблизости → Разрешить.'
const linkTimeout = 30000
const recoveryTimeout = 5000
const relayAttemptMs = 1000
const ticketPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const keyPattern = /^[0-9a-f]{64}$/

function waitForEntry(signal) {
    let deadline = performance.now() + linkTimeout
    let resolve, reject
    const promise = new Promise((accept, fail) => {
        resolve = accept
        reject = fail
    })
    const timeout = () => reject(new Error('Истекло время подключения к комнате'))
    let timer = setTimeout(timeout, linkTimeout)
    const cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    return {
        resolve: () => performance.now() < deadline ? resolve() : timeout(),
        extend(extraMs) {
            deadline += extraMs
            clearTimeout(timer)
            timer = setTimeout(timeout, Math.max(0, deadline - performance.now()))
        },
        reject,
        get deadline() { return deadline },
        promise: promise.finally(() => {
            clearTimeout(timer)
            signal.removeEventListener('abort', cancel)
        }),
    }
}

export async function openRoom(settings, signal, listing, observer, ice = new IceMetrics()) {
    const turnEnabled = isTurnEnabled()
    const planRelay = turnEnabled && new URLSearchParams(globalThis.location.search).get('turnRelay') !== '0'
    const drive = driveSettings(settings)
    const dedicatedPits = networkTrack(drive.track).pitCount
    if (dedicatedPits !== undefined && settings.pitCount !== dedicatedPits) {
        throw new Error('Число мест в питах не совпадает с каталогом трасс')
    }
    const pitCount = settings.pitCount ?? drive.limit
    if (!Number.isSafeInteger(pitCount) || pitCount < 1) throw new Error('Для комнаты нужны места в питах')
    const onRelay = relayReporter(observer, signal)
    const previous = listing && await lookupRoom(listing, onRelay)
    const seats = Array.from({ length: drive.limit }, (_, i) => i)
    const links = new Map()
    const channels = new Map()
    const attempts = new Map()
    const profiles = new Map()
    const traffic = new ChannelTraffic()
    const performanceHistory = new RoomPerformance()
    const turn = turnEnabled ? { ice, limit: drive.limit, get bots() { return bots.length } } : undefined
    let routes = new RoomRoutes(false, undefined, turn)
    let nextRelayCheck = 0
    let feed = new RoomFeed(drive.limit)
    let occupants = seats.map(() => 0)
    let botLimit = drive.botRoster?.length ?? 0
    let bots = []
    let botStates = []
    const retiringBots = new Map()
    let reserves = []
    let probe, reviewTimer, councilTimer, council, lastTransfer
    let decision = 0
    let recovering = false
    let retired = false
    let disposed = false
    const attempt = crypto.randomUUID()
    let receive, notify, entry, transferReply, releaseReply, closing
    let driverProfile, inactivity
    let firstEndpoint
    let established = !previous
    let warning = ''
    let joinHintUntil = 0
    let slot = previous ? undefined : 0
    const catalog = await openCatalog(signal, invitation, status, refresh, onRelay)
    const identity = catalog.identity
    const id = listing?.id ?? identity.publicKey
    const room = {
        id, drive, pitCount, limit: drive.limit, chain: previous?.data.chain ?? [], host: previous?.data.host ?? 0,
    }
    if (!previous) occupants[slot] = newOccupant()
    const info = {
        id, name: drive.name, track: drive.track, vehicleId: drive.vehicleId, botRoster: drive.botRoster,
        limit: room.limit, host: room.host, slots: previous?.data.slots ?? [0], expires: previous?.expires ?? 0,
        get botCount() { return drive.botCount },
        get joinHint() {
            if (performance.now() >= joinHintUntil) return ''
            return 'Гостю не удалось подключиться. ' + localNetworkHint + ' Попросите гостя повторить вход.'
        },
    }

    function rosterRecord(occupants, keys, coordinators) {
        const previous = council.current
        const revision = previous ? previous.revision + 1 : 0
        const pits = assignPits(previous, occupants, room.pitCount)
        const bots = assignBots(previous, occupants, botLimit)
        return { revision, vehicleId: drive.vehicleId, occupants, keys, coordinators, pits, botLimit, bots }
    }

    function startTiming() {
        council = createCouncil(room, identity, slot, channels, readiness, elect)
        if (!previous) {
            const keys = seats.map(peer => peer === slot ? identity.publicKey : null)
            council.adopt(rosterRecord(occupants, keys, [slot]))
            describeCouncil()
        }
        return createTrackDay(room, slot, channels,
            peer => profiles.get(peer),
            () => receive?.({ type: 'lapInterrupted' }))
    }

    let trackDay = previous ? undefined : startTiming()

    function status(text) {
        warning = text
        notify?.(text)
    }

    function newOccupant() {
        return crypto.getRandomValues(new Uint32Array(1))[0] || 1
    }

    function dispatch(peer, connected, bot) {
        receive?.({ type: 'groupLink', peer, connected, offsetMs: 0, host: room.host, epoch: room.chain.length, bot })
    }

    function updateBots() {
        const next = council.current.bots
        if (bots === next) return
        bots.forEach((peer, index) => {
            if (next.includes(peer)) return
            feed.forget(peer)
            const profile = botProfiles[drive.botRoster[index]]
            retiringBots.set(peer, { profile, until: performance.now() + botFadeMs })
        })
        bots = next
        botStates.length = next.length
        trackDay.setBots(next)
    }

    function attach() {
        if (releaseReply) cancelRotation()
        const online = !closing && !retired && !recovering && (slot === room.host || channels.has(room.host))
        if (drive.botRoster && council?.current) updateBots()
        for (const peer of seats) {
            if (peer === slot) continue
            const index = bots.indexOf(peer)
            const bot = index < 0 ? undefined : { index: drive.botRoster[index], saved: botStates[index] }
            dispatch(peer, online && (!!occupants[peer] || !!bot), bot)
        }
    }

    function forget(peer) {
        occupants[peer] = 0
        profiles.delete(peer)
        feed.forget(peer)
        dispatch(peer, false)
    }

    function isHostAlone() {
        return !disposed && !retired && !closing && slot === room.host
            && info.slots.length === 1 && info.slots[0] === slot
    }

    function stopInactivityMonitor() {
        inactivity?.setAlone(false)
        inactivity = undefined
    }

    async function refresh() {
        if (disposed || closing || retired || slot !== room.host || !room.canServe() || inactivity?.check()) return
        const generation = room.chain.length
        try {
            const expires = await catalog.publish(room, info.slots, 'refresh')
            if (expires === undefined || disposed || closing || generation !== room.chain.length) return
            info.expires = Math.max(info.expires, expires)
            status('')
        } catch {
            if (disposed || closing || generation !== room.chain.length) return
            status('Не удалось обновить объявление')
        }
    }

    function describeCouncil() {
        drive.botCount = council.current.bots.length
        info.coordinators = room.coordinators
        info.generation = room.chain.length
    }

    function readiness(forRotation = false) {
        const ready = !closing && (!forRotation || performanceHistory.isActive(performance.now()))
            && info.slots.every(peer => peer === room.host || peer === slot
                || channels.has(peer) && links.get(peer).via === undefined)
        return { ready, version: trackDay.version(), decision }
    }

    function recoveryStatus() {
        return slot === room.host ? 'Нет подтверждения большинства' : 'Восстанавливаем связь'
    }

    function reviewCouncil() {
        if (disposed || retired) return
        council.tick()
        if (closing) return
        const stalled = !council.hasQuorum()
        if (stalled !== recovering) {
            recovering = stalled
            attach()
            if (stalled) status(recoveryStatus())
            else {
                status('')
                trackDay.resume()
                if (slot === room.host) void refresh()
            }
        }
        if (slot === room.host && !stalled) reconcile()
    }

    function rosterMessage() {
        return { type: 'roster', epoch: room.chain.length, reserves, probe, record: council.current }
    }

    function selectCoordinators(slots) {
        if (slots.length < 3) return [slot]
        const guests = slots.filter(peer => peer !== slot)
        const selected = [slot]
        const candidates = new Set([...routes.reserves, ...guests])
        for (const peer of candidates) {
            if (!guests.includes(peer) || !occupants[peer]) continue
            const link = links.get(peer)
            if (!room.coordinators.includes(peer) && (!link?.synced || link.via !== undefined
                || link.offset === undefined)) continue
            if (selected.length > 1 && !room.coordinators.includes(peer)
                && !guests.every(other => other === peer || routes.connected(peer, other))) continue
            selected.push(peer)
            if (selected.length > reserveCount(slots.length)) break
        }
        return selected
    }

    function adjustBots(delta) {
        if (slot !== room.host || !drive.botRoster || closing || retired || disposed) return
        const limit = delta < 0 ? Math.max(0, council.current.bots.length - 1)
            : Math.min(drive.botRoster.length, botLimit + 1)
        if (limit === botLimit) return
        cancelRotation()
        botLimit = limit
        reconcile()
    }

    function reconcile() {
        if (closing || retired || slot !== room.host || !room.canServe() || !trackDay.settled()) return
        const next = [...occupants]
        const keys = [...council.current.keys]
        for (const peer of info.slots) {
            if (peer !== slot && (!links.has(peer) || links.get(peer).departing)) {
                next[peer] = 0
                keys[peer] = null
            }
        }
        for (const link of links.values()) {
            if (!link.pending || !link.synced || link.departing) continue
            next[link.peer] = link.pending
            keys[link.peer] = link.key
            break
        }
        const slots = seats.filter(peer => next[peer])
        const coordinators = selectCoordinators(slots)
        if (slots.length >= 3 && coordinators.length < 2) return
        if (botLimit === council.current.botLimit
            && next.every((value, peer) => value === occupants[peer])
            && coordinators.length === room.coordinators.length
            && coordinators.every((peer, i) => peer === room.coordinators[i])) return
        void council.agree(rosterRecord(next, keys, coordinators)).then(roster)
    }

    function roster(record) {
        if (disposed || retired) return
        stopSnapshotRoutes()
        council.adopt(record)
        describeCouncil()
        for (const peer of seats) {
            const link = links.get(peer)
            if (occupants[peer] && !record.occupants[peer]) {
                forget(peer)
                trackDay.depart(peer)
                if (link?.departing) {
                    link.channel.sendRoom({ type: 'left' })
                    disconnect(link, 'Участник вышел')
                }
            }
            if (record.occupants[peer] && link) link.pending = undefined
        }
        occupants = record.occupants
        info.slots = seats.filter(peer => occupants[peer])
        inactivity?.setAlone(isHostAlone())
        if (record.coordinators.length === 3) routes.reserves = record.coordinators.slice(1)
        joinHintUntil = 0
        attach()
        announceRoutes()
        trackDay.resume()
        void refresh()
        reconcile()
    }

    function announceRoutes() {
        routes.update(room, info.slots, links)
        reserves = routes.reserves
        probe = routes.probe
        room.reserves = reserves.map(peer => council.current.keys[peer])
        const message = rosterMessage()
        for (const [peer, channel] of channels) {
            if (occupants[peer]) channel.sendRoom(message)
        }
        routes.connect(links)
    }

    function takeRelayMissed() {
        let worst = 0
        for (const link of links.values()) {
            if (!link.transit) continue
            worst = Math.max(worst, link.transit.missed / link.transit.requested)
            link.transit = undefined
        }
        return worst
    }

    function reportQuality(now, sample, relayMissed) {
        const host = channels.get(room.host)
        if (!host || links.get(room.host).via !== undefined) return
        const samples = []
        const directHost = reserves.includes(slot) && ice.path(room.host) === 'direct'
        if (reserves.includes(slot) || slot === probe) {
            for (const link of links.values()) {
                if (link.peer === room.host || link.offset === undefined) continue
                const quality = link.quality.read(now)
                if (quality) samples.push([link.peer, link.ticket, quality])
                if (reserves.includes(slot) && link.via === undefined) {
                    link.channel.sendRoom({
                        type: 'relayPath', epoch: room.chain.length, revision: room.revision, ticket: link.ticket,
                        direct: directHost && ice.path(link.peer) === 'direct', planRelay,
                    })
                }
            }
        }
        host.sendRoom({
            type: 'quality', epoch: room.chain.length, revision: room.revision,
            version: trackDay.version(), samples, performance: sample && { ...sample, relayMissed },
            relays: turn && samples.length ? samples.map(([peer]) => ice.relayCount(peer)) : undefined,
            directReserves: planRelay && ice.path(room.host) === 'turn'
                ? reserves.filter(peer => canRelayThrough(peer, now)) : undefined,
        })
    }

    function canRelayThrough(peer, now) {
        const link = links.get(peer)
        return link?.planRelay && link.via === undefined && link.offset !== undefined
            && now - link.directAt < 3000 && ice.path(peer) === 'direct'
    }

    function stableRoom() {
        if (closing || disposed || retired || slot !== room.host || !council.hasQuorum()
            || room.chain.length >= maximumTransfers - 2 || !trackDay.settled()
            || links.size !== info.slots.length - 1 || bots.some((_, i) => !validBotState(botStates[i]))) return false
        return info.slots.every(peer => {
            if (peer === slot) return true
            const link = links.get(peer)
            return link?.synced && !link.departing && link.via === undefined && channels.has(peer)
        })
    }

    function observeHost(now) {
        if (!turn || !ice.roles.observing) return
        let total = 0
        let worstMs = 0
        let turnBytesPerSecond = 0
        for (const peer of info.slots) {
            if (peer === slot) continue
            const link = links.get(peer)
            if (link.via !== undefined || link.snapshotRoute?.phase === 'active') return
            const quality = link.quality.read(now)
            const speed = ice.turnBytesPerSecond(peer)
            if (!quality || speed === undefined) return
            const ping = quality[2] / 2
            total += ping
            worstMs = Math.max(worstMs, ping)
            turnBytesPerSecond += speed
        }
        const size = info.slots.length
        ice.roles.observe({ size, averageMs: total / (size - 1), worstMs, turnBytesPerSecond })
    }

    function reviewRoutes() {
        const pressure = traffic.takePressure()
        const relayMissed = takeRelayMissed()
        const now = performance.now()
        if (planRelay) {
            for (const link of links.values()) {
                if (link.snapshotRoute?.phase === 'active' && !usableSnapshotRoute(link, now)) stopSnapshotRoute(link)
            }
        }
        if (closing || retired || !room.canServe() || info.slots.length < 2) return
        const sample = performanceHistory.read(now, pressure, slot === room.host)
        if (slot !== room.host) return reportQuality(now, sample, relayMissed)
        if (info.slots.some(peer => peer !== slot && !links.has(peer))) return

        observeHost(now)
        const successor = routes.preferredHost(room, info.slots, links, stableRoom() ? sample : undefined, trackDay.version())
        if (successor) {
            void rotateHost(successor).catch(() => status('Не удалось передать роль хоста'))
            return
        }
        if (!routes.review(room.host, info.slots, links, sample)) {
            if (planRelay && now >= nextRelayCheck && stableRoom()) prepareRelay(now)
            return
        }
        const replaced = reserves.some(peer => !routes.reserves.includes(peer))
        announceRoutes()
        if (probe !== undefined) {
            links.get(probe).synced = false
            trackDay.sync(probe)
        }
        if (replaced) reconcile()
    }

    function report(link, connected) {
        channels.get(room.host)?.sendRoom({ type: 'route', peer: link.peer, ticket: link.ticket, connected })
    }

    function disconnect(link, reason, code) {
        if (links.get(link.peer) !== link) return
        stopSnapshotRoutes(link)
        clearTimeout(link.timer)
        clearTimeout(link.retry)
        links.delete(link.peer)
        channels.delete(link.peer)
        link.channel.close()
        if (closing) return
        if (slot === room.host) {
            if (!occupants[link.peer]) {
                if (code === 'initialConnectionFailed' && info.slots.length === 1 && !channels.size) {
                    joinHintUntil = performance.now() + joinHintDuration
                }
                return
            }
            reconcile()
        } else if (link.peer === room.host) {
            if (!established) {
                const hint = code === 'initialConnectionFailed' ? '. ' + localNetworkHint + ' Повторите вход.' : ''
                entry?.reject(new Error(reason + hint))
            } else {
                recovering = true
                trackDay.depart(link.peer)
                attach()
                status('Связь с хостом прервана. Повторите вход в комнату')
            }
        } else if (occupants[link.peer]) {
            report(link, false)
        }
    }

    function tryRelay(link, previous) {
        const available = reserves.filter(peer => channels.has(peer) && links.get(peer).via === undefined)
        const now = performance.now()
        const via = available.find(peer => peer !== previous && now - links.get(peer).directAt < 3000
            && ice.path(peer) === 'direct') ?? available.find(peer => peer !== previous) ?? available[0]
        if (via !== undefined) openTunnel(link, via, (link.attempt ?? 0) + 1)
        link.retry = setTimeout(() => recover(link), relayAttemptMs)
    }

    function recover(link) {
        const previous = link.via
        stopSnapshotRoutes(link)
        clearTimeout(link.retry)
        link.channel.close()
        channels.delete(link.peer)
        link.offset = link.via = link.tunnel = undefined
        if (!link.recovering) {
            link.recovering = true
            link.timer = setTimeout(() => disconnect(link, 'Нет пути к хосту'), recoveryTimeout)
        }
        if (slot !== room.host && link.peer === room.host) tryRelay(link, previous)
    }

    function lost(link, reason, code) {
        const current = links.get(link.peer)
        if (current?.snapshotRoute?.candidate === link) return stopSnapshotRoute(current)
        if (links.get(link.peer) !== link) return
        const hostRoute = slot === room.host || link.peer === room.host
        if (!closing && established && hostRoute && occupants[link.peer]) recover(link)
        else disconnect(link, reason, code)
        if (closing) return
        for (const other of links.values()) {
            if (other.via === link.peer) recover(other)
        }
    }

    function openTunnel(link, via, attempt) {
        const guest = slot === room.host ? link.peer : slot
        link.via = via
        link.attempt = attempt
        link.tunnel = createTunnel(link, identity, slot, guest, links.get(via), room.chain.length, occupants[guest])
        startChannel(link)
    }

    function prepareRelay(now) {
        if (room.coordinators.length !== 3 || probe !== undefined) return
        for (const link of links.values()) {
            if (link.snapshotRoute || link.revision !== room.revision
                || !reserves.every(peer => routes.connected(peer, link.peer))) continue
            const via = routes.relayFor(link, links, ice, now)
            if (via === undefined) continue
            beginSnapshotRoute(link, via, (link.snapshotAttempt ?? 0) + 1)
            if (!sendSwitch(link, 'prepare')) stopSnapshotRoute(link, false)
            return
        }
    }

    function beginSnapshotRoute(link, via, attempt) {
        link.snapshotAttempt = attempt
        nextRelayCheck = performance.now() + 20000
        link.snapshotRoute = {
            via, attempt, nextProbe: 0, revision: room.revision,
            metrics: slot === room.host ? ice.startSnapshotRelay() : undefined,
            timer: setTimeout(() => stopSnapshotRoute(link), 4000),
        }
    }

    function startCandidate(link) {
        const route = link.snapshotRoute
        const candidate = route.candidate = {
            peer: link.peer, key: link.key, ticket: link.ticket, relayKey: link.relayKey, planned: true,
        }
        openTunnel(candidate, route.via, route.attempt)
    }

    function sendSwitch(link, action, { via, attempt, revision } = link.snapshotRoute) {
        return link.channel.sendRoom({ type: 'relaySwitch', action, via, attempt, epoch: room.chain.length, revision })
    }

    function stopSnapshotRoute(link, notify = true, reason = 'fallback') {
        const route = link.snapshotRoute
        if (!route) return
        route.metrics?.stop(closing || disposed || link.departing ? 'cancelled' : reason)
        link.snapshotRoute = undefined
        nextRelayCheck = performance.now() + 20000
        clearTimeout(route.timer)
        route.candidate?.channel.close()
        if (notify && !disposed) sendSwitch(link, 'cancel', route)
    }

    function stopSnapshotRoutes(lost) {
        if (!planRelay) return
        for (const link of links.values()) {
            if (!lost) stopSnapshotRoute(link, true, 'cancelled')
            else if (link === lost) stopSnapshotRoute(link, false, 'lost')
            else if (link.snapshotRoute?.via === lost.peer) stopSnapshotRoute(link)
        }
    }

    function eligibleForRelay(link, via, now) {
        return planRelay && established && !closing && !retired && !recovering && room.canServe()
            && link.via === undefined && link.peer === room.host && !reserves.includes(slot)
            && reserves.includes(via) && room.coordinators.includes(via) && probe === undefined
            && ice.path(room.host) === 'turn' && canRelayThrough(via, now)
    }

    function usableSnapshotRoute(link, now) {
        const { via, revision, candidate, snapshotAt } = link.snapshotRoute
        const measured = candidate.channel.stats().rttMs
        if (room.revision !== revision || measured === null || measured > 180
            || now - candidate.clockAt >= 2500 || now - snapshotAt >= 1500) return false
        if (slot !== room.host) return eligibleForRelay(link, via, now)
        return room.canServe() && stableRoom() && reserves.every(peer => routes.connected(peer, link.peer))
            && routes.relayFor(link, links, ice, now, measured) === via
    }

    function switchControl(link, { action, via, attempt, epoch, revision }) {
        if (epoch !== room.chain.length || !Number.isSafeInteger(attempt)) return
        if (action === 'prepare') {
            if (!link.snapshotRoute && revision === room.revision && attempt > (link.snapshotAttempt ?? 0)
                && eligibleForRelay(link, via, performance.now())) {
                beginSnapshotRoute(link, via, attempt)
                startCandidate(link)
            }
            return
        }
        const route = link.snapshotRoute
        if (!route || via !== route.via || attempt !== route.attempt) return
        if (action === 'cancel') return stopSnapshotRoute(link, false, 'remote')
        if (route.phase !== 'confirmed' || action !== (slot === room.host ? 'ready' : 'start')) return
        if (!usableSnapshotRoute(link, performance.now())) return stopSnapshotRoute(link)
        if (slot === room.host && !sendSwitch(link, 'start')) return stopSnapshotRoute(link, false)
        clearTimeout(route.timer)
        route.phase = 'active'
        ice.resetSnapshotStream(link.peer)
        route.metrics?.activate()
    }

    function sendProbe(link, type) {
        if (!link.snapshotRoute.candidate.channel.sendRoom({ type })) stopSnapshotRoute(link)
    }

    function verifyCandidate(link) {
        const route = link.snapshotRoute
        if (!route?.received || !route.verified || route.phase) return
        if (!usableSnapshotRoute(link, performance.now())) return stopSnapshotRoute(link)
        route.phase = 'verified'
        if (slot === room.host) sendProbe(link, 'relayCommit')
    }

    function candidateControl(link, message) {
        const route = link.snapshotRoute
        if (message.type === 'relayVerified') {
            route.verified = true
            verifyCandidate(link)
        } else if (message.type === 'relayCommit' && slot !== room.host && route.phase === 'verified') {
            route.phase = 'accepted'
            sendProbe(link, 'relayAccepted')
        } else if (message.type === 'relayAccepted' && slot === room.host && route.phase === 'verified') {
            route.phase = 'confirmed'
            sendProbe(link, 'relayActivated')
        } else if (message.type === 'relayActivated' && slot !== room.host && route.phase === 'accepted') {
            if (!usableSnapshotRoute(link, performance.now())) return stopSnapshotRoute(link)
            route.phase = 'confirmed'
            if (!sendSwitch(link, 'ready')) stopSnapshotRoute(link, false)
        }
    }

    function snapshotLink(peer) {
        const link = links.get(peer)
        const route = link.snapshotRoute
        return route?.phase === 'active' ? route.candidate : link
    }

    function* snapshotChannels() {
        for (const peer of channels.keys()) {
            const { channel, via } = snapshotLink(peer)
            yield [peer, channel, via]
        }
    }

    function sendSnapshotProbes(snapshot) {
        for (const peer of channels.keys()) {
            const route = links.get(peer).snapshotRoute
            if (route?.candidate?.offset === undefined || route.verified || performance.now() < route.nextProbe) continue
            route.nextProbe = performance.now() + 250
            route.candidate.channel.sendSnapshot(snapshot)
        }
    }

    function transit(relay, guest, content, packet, ticket) {
        if (relay.via !== undefined || relay.offset === undefined || !occupants[guest]
            || guest === room.host || !seats.includes(guest)) return
        if (slot !== guest && slot !== room.host) {
            if (!reserves.includes(slot) || relay.peer !== guest && relay.peer !== room.host) return
            const target = links.get(relay.peer === guest ? room.host : guest)
            if (!target || target.offset === undefined || target.via !== undefined) return
            if (packet) {
                const transit = target.transit ??= { requested: 0, missed: 0 }
                transit.requested++
                const sent = target.channel.sendTransit(packet)
                if (!sent) transit.missed++
                ice.transit(sent)
            } else target.channel.sendRoom({ type: 'relay', guest, content, ticket: links.get(guest).ticket })
            return
        }

        const link = links.get(slot === guest ? room.host : guest)
        if (!link || !reserves.includes(relay.peer)) return
        const route = link.snapshotRoute
        const planned = route?.via === relay.peer
        if (packet) {
            if (planned) route.candidate?.tunnel.receivePacket(packet)
            if (link.via === relay.peer) link.tunnel.receivePacket(packet)
            return
        }
        if (slot === guest && link.via !== relay.peer && !planned) return
        if (slot === room.host && !routes.hasTicket(guest, relay.peer, ticket)) return
        const message = readRelayMessage(link, identity, relay.peer, room.chain.length, occupants[guest], content)
        if (!message) return
        if (message.planned) {
            if (planned && message.attempt === route.attempt) {
                if (!route.candidate && slot === room.host && message.sequence === 0) startCandidate(link)
                route.candidate?.tunnel.receiveMessage(message)
            }
            return
        }
        if (slot === room.host && !closing && message.sequence === 0 && message.attempt > (link.attempt ?? 0)) {
            recover(link)
            openTunnel(link, relay.peer, message.attempt)
        }
        if (link.via === relay.peer) link.tunnel.receiveMessage(message)
    }

    function ready(link, offset) {
        if (link.planned) {
            link.offset = offset
            link.clockAt = performance.now()
            return
        }
        if (closing || links.get(link.peer) !== link) return
        clearTimeout(link.timer)
        clearTimeout(link.retry)
        link.recovering = false
        link.offset = offset
        channels.set(link.peer, link.channel)
        if (slot !== room.host) {
            if (link.peer !== room.host) report(link, true)
            else if (link.via !== undefined) {
                for (const other of links.values()) {
                    if (other !== link && other.offset !== undefined) report(other, true)
                }
                trackDay.resume()
                attach()
            }
            return
        }

        joinHintUntil = 0
        if (link.via === undefined) link.pending = newOccupant()
        link.synced = false
        trackDay.sync(link.peer)
        if (link.via !== undefined) link.channel.sendRoom(rosterMessage())
        for (const [peer, profile] of profiles) {
            if (peer !== slot) link.channel.sendRoom({ type: 'driver', peer, profile })
        }
    }

    function updateProfile(peer, profile) {
        profiles.set(peer, profile)
        trackDay.updateProfile(peer, profile)
        if (slot !== room.host || peer === slot) return
        for (const [other, channel] of channels) {
            if (other !== peer) channel.sendRoom({ type: 'driver', peer, profile })
        }
    }

    function activeRoute(peer) {
        return slot === room.host || peer === room.host || reserves.includes(slot) || reserves.includes(peer)
    }

    function* activeChannels() {
        for (const [peer, channel] of channels) {
            if (!occupants[peer] || !activeRoute(peer)) continue
            yield channel
            const route = links.get(peer).snapshotRoute
            if (route?.phase === 'active') yield route.candidate.channel
        }
    }

    function controlLossPct(now) {
        if (slot !== room.host || info.slots.length < 2) return null
        const totals = { sent: 0, lost: 0 }
        for (const peer of channels.keys()) {
            const link = links.get(peer)
            if (occupants[peer] && link.via === undefined) link.quality.countProbes(now, totals)
        }
        return totals.sent ? 100 * totals.lost / totals.sent : null
    }

    function fromOwner(link, state) {
        return !closing && !retired && council.hasQuorum() && link.offset !== undefined && state.slot !== slot
            && (slot === room.host ? link.peer === state.slot : link.peer === room.host)
            && state.epoch === room.chain.length
            && (bots.includes(state.slot)
                ? link.peer === room.host && state.occupant === room.revision + 1
                : occupants[state.slot] && state.occupant === occupants[state.slot])
    }

    function snapshotFrom(link, snapshot) {
        const owner = links.get(link.peer)
        const route = owner?.snapshotRoute
        if (owner !== link && route?.candidate !== link) return
        if (!fromOwner(link, snapshot) || snapshot.host !== room.host || snapshot.vehicleId !== drive.vehicleId) return
        if (!!snapshot.forwarded !== (link.peer !== snapshot.slot)) return
        if (link.peer !== room.host && snapshot.hz !== 60) return
        if (link.planned) {
            if (snapshot.slot === link.peer) route.snapshotAt = performance.now()
            if (!route.received && snapshot.slot === link.peer) {
                route.received = true
                sendProbe(owner, 'relayVerified')
                verifyCandidate(owner)
            }
            if (route.phase !== 'active' && route.phase !== 'confirmed') return
        }
        if (snapshot.slot === room.host) decision = Math.max(decision, snapshot.decision)
        snapshot.time -= link.offset
        if (!feed.accept(snapshot)) return
        if (route?.phase !== 'active') ice.snapshot(link.peer, snapshot, link.via)
        receive?.({ type: 'groupSnapshot', snapshot })
    }

    function eventFrom(link, event) {
        if (!fromOwner(link, event)) return
        if (event.type === 'impact') {
            if (link.peer !== room.host || event.slot !== room.host || event.recipient !== slot) return
            event.time -= link.offset
        } else if (event.type === 'stop') {
            feed.stop(event.slot, event.generation)
            if (slot === room.host) {
                for (const [peer, channel] of channels) {
                    if (peer !== event.slot) channel.sendEvent(event)
                }
            }
        } else return
        receive?.({ type: 'groupEvent', event, epoch: event.epoch })
    }

    function send(message) {
        if (message.type === 'hostReleased') {
            releaseReply?.(message.release)
            return
        }
        if (closing || retired || !occupants[slot] || !council.hasQuorum()) return
        const epoch = room.chain.length
        const occupant = occupants[slot]
        if (message.type === 'groupEvent') {
            if (message.epoch !== epoch) return
            const event = { ...message.event, epoch, occupant }
            if (event.type === 'impact' && slot === room.host) channels.get(event.recipient)?.sendEvent(event)
            else if (event.type === 'stop') channels.get(room.host)?.sendEvent(event)
            return
        }

        if (message.snapshot.epoch !== epoch || message.snapshot.host !== room.host
            || message.snapshot.vehicleId !== drive.vehicleId) return
        const snapshot = { ...message.snapshot, occupant, hz: 60 }
        if (slot === room.host) {
            decision = Math.max(decision, snapshot.decision)
            for (const frame of message.bots ?? []) {
                const peer = frame.snapshot.slot
                const index = bots.indexOf(peer)
                if (index < 0 || frame.snapshot.vehicleId !== drive.vehicleId) continue
                botStates[index] = frame.saved
                feed.accept({ ...frame.snapshot, epoch, occupant: room.revision + 1 })
                if (frame.lap) {
                    cancelRotation()
                    trackDay.recordBot(peer, frame.lap)
                }
            }
            feed.publish(snapshot, snapshotChannels())
        } else if (channels.has(room.host)) {
            snapshotLink(room.host).channel.sendSnapshot(snapshot)
        }
        if (planRelay) sendSnapshotProbes(snapshot)
    }

    function connect(peer, key, ticket, allowTurn = true) {
        if (links.has(peer)) disconnect(links.get(peer), 'Заезд участника завершён')
        const link = { peer, key, ticket, allowTurn, quality: new LinkQuality() }
        links.set(peer, link)
        link.deadline = performance.now() + linkTimeout
        function expire() {
            link.channel.expire()
            disconnect(link, 'Участник не ответил')
        }
        if (!established && peer === room.host || slot === room.host && !occupants[peer]) {
            link.extendEntry = extraMs => {
                if (links.get(peer) !== link || link.offset !== undefined) return
                if (!established) entry.extend(extraMs)
                link.deadline += extraMs
                clearTimeout(link.timer)
                link.timer = setTimeout(expire, Math.max(0, link.deadline - performance.now()))
            }
        }
        startChannel(link)
        link.timer = setTimeout(expire, linkTimeout)
        return link
    }

    function startChannel(link) {
        const { peer, ticket, tunnel } = link
        const admission = slot === room.host || peer === room.host
        const endpoint = firstEndpoint
        firstEndpoint = undefined
        link.channel = startGroupChannel({
            slot, peer, room: ticket, track: drive.track, endpoint, tunnel, traffic, relay: true, limit: room.limit,
            ice, turnEnabled: !tunnel && turnEnabled && link.allowTurn,
            turnPreferredSlot: admission ? room.host : undefined,
            turnDeadline: !established ? entry.deadline : link.deadline,
            turnJoining: !established && peer === room.host,
            extendEntry: link.extendEntry,
            onTurnAvailable() {
                ice.agreed(peer)
                if (peer !== room.host && slot !== room.host) {
                    channels.get(room.host)?.sendRoom({ type: 'pendingRoute', peer, ticket })
                }
            },
            onTransit: tunnel ? undefined : data => {
                const packet = new Uint8Array(data)
                if (!link.quality.receive(link.channel, packet)) transit(link, packet[0], undefined, packet)
            },
            onStatus() {},
            onReady: offset => ready(link, offset),
            onClock: (offset, rtt) => {
                if (link.former) return
                link.offset = offset
                if (link.planned) {
                    link.clockAt = performance.now()
                    return
                }
                if (!tunnel && info.slots.length >= 2 && (slot === room.host
                    || peer !== room.host && (reserves.includes(slot) || slot === probe))) {
                    ice.probe(peer, link.quality.sample(link.channel, rtt))
                }
                trackDay.followClock(peer, offset)
                if (slot === room.host) routes.connect(links)
            },
            onRoom: message => control(link, message),
            onProfile: profile => {
                if (links.get(peer) === link && (slot === room.host || peer === room.host)) updateProfile(peer, profile)
            },
            onEvent: event => {
                if (links.get(peer) === link) eventFrom(link, event)
            },
            onSnapshot: snapshot => snapshotFrom(link, snapshot),
            onClose: (reason, code) => lost(link, reason, code),
        })
        if (driverProfile && !link.planned) link.channel.setDriverProfile(driverProfile)
    }

    function invitation(sender, envelope, message) {
        if (closing || envelope.roomId !== id || !message) return
        if (slot === room.host && message.type === 'enter' && !retired) {
            if (message.generation !== room.chain.length || message.physics !== drive.physics
                || message.trackVersion !== drive.trackVersion) return
            const now = nowSeconds()
            for (const [token, expiry] of attempts) {
                if (expiry <= now) attempts.delete(token)
            }
            if (attempts.size >= 64 || attempts.has(envelope.attempt)) return
            attempts.set(envelope.attempt, now + 30)
            if (message.vehicleId !== drive.vehicleId) {
                catalog.send(sender, id, envelope.attempt, { type: 'vehicleDenied' }).catch(() => {})
                return
            }
            if (message.pitCount !== room.pitCount) {
                catalog.send(sender, id, envelope.attempt, { type: 'incompatible' }).catch(() => {})
                return
            }
            if (!council.hasQuorum()) {
                catalog.send(sender, id, envelope.attempt, { type: 'recovering' }).catch(() => {})
                return
            }
            if ([...links.values()].some(link => link.key === sender)) return
            const available = seats.filter(seat => seat !== slot && !occupants[seat]
                && (!links.has(seat) || links.get(seat).former))
            const peer = available.find(seat => !bots.includes(seat)) ?? available[0]
            if (peer === undefined) {
                catalog.send(sender, id, envelope.attempt, { type: 'full' }).catch(() => {})
                return
            }
            const ticket = crypto.randomUUID()
            const link = connect(peer, sender, ticket)
            catalog.send(sender, id, envelope.attempt, { type: 'seat', slot: peer, ticket, vehicleId: drive.vehicleId })
                .catch(() => disconnect(link, 'Не удалось выдать место'))
            return
        }

        if (!entry || slot !== undefined || sender !== previous.host || envelope.attempt !== attempt) return
        if (['vehicleDenied', 'incompatible', 'recovering', 'full'].includes(message.type)) ice.denied()
        if (message.type === 'vehicleDenied' || message.type === 'seat' && message.vehicleId !== drive.vehicleId) {
            entry.reject(new Error('Автомобиль не совпадает с машиной хоста. Повторите поиск'))
            return
        }
        if (message.type === 'incompatible') entry.reject(new Error('Число мест в питах не совпадает с трассой хоста'))
        if (message.type === 'recovering') entry.reject(new Error('В комнате восстанавливается связь. Повторите вход позже'))
        if (message.type === 'full') entry.reject(new Error('Комната заполнена'))
        if (message.type !== 'seat' || !seats.includes(message.slot) || message.slot === room.host
            || !ticketPattern.test(message.ticket)) return
        slot = message.slot
        trackDay = startTiming()
        connect(room.host, sender, message.ticket)
    }

    function needsRoute(peer) {
        return activeRoute(peer) || probe === slot || probe === peer
    }

    function acceptRoster({ epoch, record, reserves: backups, probe: candidate }) {
        if (epoch !== room.chain.length || !record || record.revision < room.revision) return
        const changed = record.revision !== room.revision
        if (changed && (!council.valid(record, room.host, epoch)
            || record.keys[slot] !== identity.publicKey || record.keys[room.host] !== links.get(room.host).key)) return
        const next = changed ? record.occupants : occupants
        const slots = seats.filter(peer => next[peer])
        if (!Array.isArray(backups) || backups.length > reserveCount(slots.length)
            || !backups.every(peer => slots.includes(peer) && peer !== room.host)
            || new Set(backups).size !== backups.length
            || candidate !== undefined && (!slots.includes(candidate) || candidate === room.host
                || backups.includes(candidate))) return

        if (changed) {
            stopSnapshotRoutes()
            council.adopt(record)
            botLimit = record.botLimit
            describeCouncil()
        }
        info.slots = slots
        reserves = backups
        probe = candidate
        for (const peer of seats) {
            if (occupants[peer] && occupants[peer] !== next[peer]) forget(peer)
        }
        occupants = next
        for (const link of links.values()) {
            if (link.peer === room.host) continue
            if (changed) link.directAt = undefined
            if (!slots.includes(link.peer) || !needsRoute(link.peer)) {
                disconnect(link, 'Изменился состав комнаты')
            }
        }
        const host = links.get(room.host)
        if (host?.via !== undefined && !reserves.includes(host.via)) recover(host)
        attach()
        if (!established && channels.has(room.host)) entry.resolve()
        else if (changed && room.coordinators.includes(slot)) trackDay.resume()
    }

    function connectReserve({ peer, key, ticket, replace, allowTurn }) {
        if (!info.slots.includes(peer) || peer === slot || peer === room.host
            || !needsRoute(peer)
            || !keyPattern.test(key) || !ticketPattern.test(ticket)) return
        const link = links.get(peer)
        if (!replace && link?.key === key && link.offset !== undefined) {
            link.directAt = undefined
            link.ticket = ticket
            report(link, true)
        } else {
            const required = reserves.includes(slot) || reserves.includes(peer)
            connect(peer, key, ticket, required && (allowTurn === undefined || allowTurn === true))
        }
    }

    function control(link, message) {
        if (!message || disposed || retired) return
        const owner = links.get(link.peer)
        if (owner?.snapshotRoute?.candidate === link) return candidateControl(owner, message)
        if (links.get(link.peer) !== link) return
        if (message.type === 'relaySwitch') return switchControl(link, message)
        if (lastTransfer && slot === room.host && message.epoch === lastTransfer.epoch
            && (message.type === 'pulse' && link.former || message.type === 'recoverHost')) {
            link.channel.sendRoom(lastTransfer)
            if (occupants[link.peer]) {
                link.channel.sendRoom(rosterMessage())
                trackDay.sync(link.peer)
            }
            return
        }
        if (message.type === 'pulse') {
            if (message.epoch === room.chain.length + 1 && reserves.includes(link.peer)) {
                link.channel.sendRoom({ type: 'recoverHost', epoch: room.chain.length })
                return
            }
            if (message.epoch === room.chain.length && link.peer === room.host
                && (room.revision === undefined || message.revision > room.revision)) {
                link.channel.sendRoom({ type: 'recoverRoster', epoch: room.chain.length })
                return
            }
        }
        if (message.type === 'recoverRoster' && slot === room.host && occupants[link.peer]
            && message.epoch === room.chain.length) {
            link.channel.sendRoom(rosterMessage())
            return
        }
        if (message.type === 'relay') {
            if (typeof message.content === 'string') transit(link, message.guest, message.content, undefined, message.ticket)
            return
        }
        if (message.type === 'relayPath' && link.via === undefined && reserves.includes(link.peer)
            && message.epoch === room.chain.length && message.ticket === link.ticket) {
            if (message.revision !== undefined && message.revision !== room.revision) return
            link.directAt = message.direct === true ? performance.now() : undefined
            link.planRelay = message.planRelay === true && message.revision === room.revision
            return
        }
        if (message.type === 'handover' && !closing) {
            void acceptHost(link, message).catch(() => status('Не удалось принять комнату'))
            return
        }
        if (message.type === 'left' && closing && link.peer === room.host) {
            transferReply?.(link)
            return
        }
        if (['pulse', 'echo', 'prepare', 'approved', 'cancelTransfer', 'available', 'elect'].includes(message.type)) {
            if (link.offset !== undefined && !retired) council.receive(link.peer, message)
            return
        }
        if (closing && message.type === 'accepted') {
            transferReply?.(link)
            return
        }
        if (message.type === 'trackDay') {
            if (link.offset !== undefined && !retired && (!closing || !trackDay.settled())) trackDay.receive(link.peer, message, link.offset)
            return
        }
        if (slot === room.host) {
            if (message.type === 'leave') {
                link.departing = true
                reconcile()
            }
            if (message.type === 'pendingRoute') routes.pending(link.peer, message)
            if (message.type === 'route') {
                const guest = links.get(message.peer)
                if (!closing && message.connected === false && guest?.via === link.peer
                    && routes.hasTicket(link.peer, message.peer, message.ticket)) recover(guest)
                routes.report(link.peer, message)
            }
            if (message.type === 'quality' && message.epoch === room.chain.length && message.revision === room.revision) {
                routes.reportQuality(link.peer, message.samples, message.relays)
                link.performance = validPerformance(message.performance) ? message.performance : undefined
                link.directReserves = Array.isArray(message.directReserves) && message.directReserves.length <= 2
                    ? message.directReserves : undefined
                link.reportedAt = performance.now()
                link.version = message.version
                link.revision = message.revision
            }
            if (message.type === 'synced' && message.epoch === room.chain.length) {
                link.synced = true
                reconcile()
            }
            return
        }
        if (link.peer !== room.host || closing) return
        if (message.type === 'roster') acceptRoster(message)
        else if (message.type === 'connect') connectReserve(message)
        else if (message.type === 'driver') {
            const { peer, profile } = message
            if (info.slots.includes(peer) && peer !== slot && peer !== room.host
                && validNickname(profile?.nickname) && isPaintId(profile.color)) profiles.set(peer, profile)
        }
    }

    function succession(successor) {
        const next = [...occupants]
        const keys = [...council.current.keys]
        next[room.host] = 0
        keys[room.host] = null
        const coordinators = [successor]
        if (info.slots.length > 3) {
            const candidates = [...room.coordinators, ...info.slots]
            const reserve = candidates.find(peer => next[peer] && peer !== successor
                && (slot !== room.host || links.get(peer)?.synced))
            if (reserve === undefined) return
            coordinators.push(reserve)
        }
        return rosterRecord(next, keys, coordinators)
    }

    function elect(state, proof) {
        if (closing || retired || state.successor !== slot) return
        const message = { type: 'handover', successor: slot, state, proof, epoch: room.chain.length }
        for (const channel of channels.values()) channel.sendRoom(message)
        void acceptHost(undefined, message).catch(() => status('Не удалось принять комнату'))
    }

    function rotationRecord(successor) {
        const coordinators = info.slots.length > 2 ? [successor, room.host] : [successor]
        return { ...council.current, revision: room.revision + 1, coordinators, mandate: undefined }
    }

    function cancelRotation() {
        council.cancelTransfer()
        releaseReply?.()
        releaseReply = undefined
    }

    function releaseHost(successor) {
        const release = crypto.randomUUID()
        return new Promise(resolve => {
            releaseReply = token => {
                if (token === undefined || token === release) resolve(token === release)
            }
            receive({
                type: 'groupLink', peer: successor, connected: true, offsetMs: 0,
                host: successor, epoch: room.chain.length + 1, release,
            })
        })
    }

    async function rotateHost(successor) {
        if (!receive) return
        const version = trackDay.version()
        const timer = setTimeout(cancelRotation, 700)
        let releasing = false
        try {
            const record = await council.agree(rotationRecord(successor.peer), version)
            if (!record) return
            releasing = true
            const released = await releaseHost(successor.peer)
            releaseReply = undefined
            if (!released || !stableRoom() || version !== trackDay.version() || links.get(successor.peer) !== successor
                || !info.slots.every(peer => peer === slot || peer === successor.peer || routes.connected(peer, successor.peer))) return

            const message = handoverMessage(successor, record)
            if (!successor.channel.sendRoom(message)) return
            for (const [peer, channel] of channels) {
                if (peer !== successor.peer) channel.sendRoom(message)
            }
            await acceptHost(undefined, message)
        } finally {
            clearTimeout(timer)
            cancelRotation()
            if (releasing && slot === room.host && !closing && !disposed) attach()
        }
    }

    async function acceptHost(sender, message) {
        const { successor, state, proof, epoch } = message
        if (epoch !== room.chain.length || !council.current || !reserves.includes(successor)) return
        const former = room.host
        const current = council.current
        const key = current.keys[successor]
        if (state) {
            if (sender && (sender.peer !== successor || sender.key !== key) || !sender && slot !== successor
                || state.revision !== room.revision || state.successor !== successor
                || proof?.mandate?.sig !== current.mandate?.sig || proof?.digest !== stateDigest(state)) return
        } else if (sender && sender.peer !== former && sender.peer !== successor
            || !sender && slot !== former || proof?.mandate) return
        if (readSuccessor(proof, current.keys[former], id, epoch + 1) !== key) return
        const record = state ? succession(successor) : message.record
        if (!council.valid(record, successor, epoch + 1) || record.revision !== room.revision + 1
            || record.keys[successor] !== key) return
        const retained = !!record.occupants[former]
        if (!state && !retained && slot === successor && council.votedForSuccessor) return
        if (retained && stateDigest(record) !== stateDigest(rotationRecord(successor))) return

        catalog.stopRefresh()
        stopSnapshotRoutes()
        performanceHistory.clearCurrent()
        room.chain.push(proof)
        info.host = room.host = successor
        for (const link of links.values()) {
            link.directAt = undefined
            link.directReserves = undefined
        }
        reserves = reserves.filter(peer => peer !== successor)
        feed = new RoomFeed(room.limit)
        routes = new RoomRoutes(true, retained ? current.keys[former] : undefined, turn)
        if (turn && slot === former) ice.roles.stop()
        probe = undefined
        decision = 0
        lastTransfer = message
        retired = !retained && slot === former
        const previous = links.get(former)
        if (!retained && previous) {
            clearTimeout(previous.retry)
            clearTimeout(previous.timer)
            previous.former = true
            previous.offset = undefined
            channels.delete(former)
            previous.timer = setTimeout(() => disconnect(previous, 'Хост сменился'), recoveryTimeout)
        }
        if (retained) reserves.unshift(former)
        else {
            info.slots = info.slots.filter(peer => peer !== former)
            forget(former)
        }
        occupants = record.occupants
        council.adopt(record, retained && slot === successor)
        botLimit = record.botLimit
        describeCouncil()
        inactivity?.setAlone(isHostAlone())
        recovering = !council.hasQuorum()
        if (retired) {
            trackDay.depart(successor)
            status('Хост сменился. Повторите вход в комнату')
            dispose()
            return
        }
        if (!state && successor === slot) {
            for (const [peer, channel] of channels) {
                if (peer !== former) channel.sendRoom(message)
            }
        }
        status(recovering ? recoveryStatus() : '')
        trackDay.transfer(retained ? undefined : former)
        if (drive.botRoster && successor === slot) {
            botStates = bots.map((_, index) => {
                const saved = message.botStates?.[index]
                return validBotState(saved) ? saved : undefined
            })
        }
        attach()
        if (successor === slot) {
            if (turn && !state) ice.roles.start(retained ? 'rotation' : 'leave', info.slots.length)
            routes.reserves = reserves
            for (const peer of channels.keys()) {
                links.get(peer).synced = false
                trackDay.sync(peer)
            }
            announceRoutes()
            council.tick()
            await refresh()
        }
        if (!state && !retained && successor === slot) sender.channel.sendRoom({ type: 'accepted' })
    }

    function transferTo(recipients, message, timeout) {
        if (!recipients.size) return
        return new Promise(resolve => {
            const timer = setTimeout(resolve, timeout)
            transferReply = link => {
                if (!recipients.delete(link.peer) || recipients.size) return
                clearTimeout(timer)
                resolve()
            }
            for (const peer of recipients) channels.get(peer)?.sendRoom(message)
        })
    }

    function handoverMessage(successor, record) {
        const transferred = transferRoom({ id, host: identity, chain: room.chain },
            { publicKey: successor.key }, nowSeconds())
        return {
            type: 'handover', successor: successor.peer, proof: transferred.chain.at(-1),
            epoch: room.chain.length, record, botStates: drive.botRoster ? botStates : undefined,
        }
    }

    async function handover(successor) {
        routes.recordExitChoice()
        const next = succession(successor.peer)
        if (!next) throw new Error('Нет готового резерва')
        const record = await Promise.race([
            council.agree(next),
            new Promise(resolve => setTimeout(resolve, 2000)),
        ])
        if (!record) throw new Error('Смена состава не подтверждена')
        const message = handoverMessage(successor, record)
        await transferTo(new Set([successor.peer]), message, 2000)
    }

    function dispose() {
        if (disposed) return
        window.removeEventListener('pagehide', closeOnPageHide)
        disposed = true
        if (turn) ice.roles.stop()
        stopInactivityMonitor()
        stopSnapshotRoutes()
        clearInterval(reviewTimer)
        clearInterval(councilTimer)
        trackDay?.close()
        catalog.close()
        firstEndpoint?.events.close()
        firstEndpoint?.snapshots.close()
        firstEndpoint?.pc.close()
        firstEndpoint = undefined
        for (const link of links.values()) {
            clearTimeout(link.timer)
            clearTimeout(link.retry)
            link.channel.close()
        }
        links.clear()
        channels.clear()
        attach()
        receive = notify = undefined
    }

    async function leave() {
        stopSnapshotRoutes()
        catalog.stopRefresh()
        if (retired || !established) return
        cancelRotation()
        if (slot !== room.host) {
            if (!channels.has(room.host)) return
            return transferTo(new Set([room.host]), { type: 'leave' }, 2000)
        }
        if (info.slots.length === 1 && room.canServe()) return catalog.publish(room, [], 'close')
        const deadline = performance.now() + 2000
        do {
            const successor = routes.successor(info.slots, room.host, links)
            if (successor && room.canServe() && trackDay.settled()) return handover(successor)
            await new Promise(resolve => setTimeout(resolve, 50))
        } while (performance.now() < deadline)
        throw new Error('Нет готового преемника')
    }

    function close() {
        closing ??= leave().catch(() => status('Не удалось подтвердить выход из комнаты')).finally(dispose)
        stopInactivityMonitor()
        return closing
    }

    function closeOnPageHide() {
        if (closing) return
        if (slot !== room.host || !council.current?.mandate) {
            void close()
            return
        }
        closing = Promise.resolve()
        dispose()
    }

    try {
        signal.throwIfAborted()
        if (previous) {
            entry = waitForEntry(signal)
            ice.signal(turnEnabled)
            catalog.send(previous.host, id, attempt, {
                type: 'enter', generation: room.chain.length, physics: drive.physics, trackVersion: drive.trackVersion,
                pitCount: room.pitCount, vehicleId: drive.vehicleId,
            }).catch(entry.reject)
            await entry.promise
            established = true
        } else {
            // В Chrome первый RTCPeerConnection может блокировать опрос управления дольше защитного порога.
            firstEndpoint = createEndpoint()
            info.expires = await catalog.publish(room, info.slots)
        }
        if (signal.aborted) {
            await close()
            signal.throwIfAborted()
        }
    } catch (error) {
        if (!signal.aborted && !established) links.get(room.host)?.channel.expire()
        dispose()
        throw error
    }

    reviewTimer = setInterval(reviewRoutes, 1000)
    councilTimer = setInterval(reviewCouncil, 200)
    window.addEventListener('pagehide', closeOnPageHide)
    return {
        room: info, trackDay, ice,
        options: { slot, track: drive.track, room: id, pit: council.current.pits.find(([peer]) => peer === slot)[1] },
        bind(onInput, onStatus) {
            receive = onInput
            notify = onStatus
            notify(warning)
            attach()
        },
        attach, close, send, adjustBots,
        monitorInactivity(monitor) {
            inactivity = monitor
            inactivity.setAlone(isHostAlone())
        },
        tryCloseIfAlone() {
            if (!isHostAlone() || links.size) return
            return close()
        },
        clearCurrentPerformance() {
            performanceHistory.clearCurrent()
            cancelRotation()
        },
        reportPerformance(sample) {
            performanceHistory.report(sample)
        },
        setDriverProfile(profile) {
            driverProfile = profile
            updateProfile(slot, profile)
            for (const link of links.values()) link.channel.setDriverProfile(profile)
        },
        opponentProfile(peer) {
            const retiring = retiringBots.get(peer)
            if (!occupants[peer] && retiring && retiring.until > performance.now()) return retiring.profile
            const index = bots.indexOf(peer)
            return index < 0 ? profiles.get(peer) : botProfiles[drive.botRoster[index]]
        },
        stats() {
            const now = performance.now()
            const link = links.get(room.host)
            const peers = slot === room.host || channels.has(room.host) ? info.slots.length - 1 : 0
            const stats = groupStats(room.host, peers, activeChannels())
            if (planRelay && slot === room.host) {
                stats.snapshotRelays = []
                for (const link of links.values()) {
                    if (link.snapshotRoute?.phase === 'active') {
                        stats.snapshotRelays.push({ peer: link.peer, via: link.snapshotRoute.via })
                    }
                }
            }
            if (link?.snapshotRoute?.phase === 'active') stats.snapshotVia = link.snapshotRoute.via
            stats.recovering = recovering || !!link?.recovering
            if (stats.recovering) {
                stats.rttMs = null
            } else if (slot !== room.host) {
                stats.via = link?.via
                stats.rttMs = channels.get(room.host)?.stats().rttMs ?? null
            }
            stats.controlLossPct = stats.recovering ? null : controlLossPct(now)
            return { ...stats, ...traffic.stats(now) }
        },
    }
}
