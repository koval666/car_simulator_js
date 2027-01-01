import { connectionTimeoutMs, waitForOpen } from './rtcLink.js'
import { TurnRoomError } from './turnSession.js'

function observeSide({ id, endpoint }, signal, fail) {
    const { pc, events, snapshots } = endpoint
    const codes = new Set()
    const pending = []
    let ready = false
    let collected = 0
    let applied = 0

    pc.addEventListener('icecandidateerror', ({ errorCode }) => {
        if (Number.isInteger(errorCode) && errorCode >= 300 && errorCode <= 799) codes.add(errorCode)
    }, { signal })
    pc.addEventListener('connectionstatechange', () => {
        if (pc.connectionState === 'failed') fail(`сбой соединения на стороне ${id}`)
    }, { signal })

    async function apply(candidate) {
        try {
            await pc.addIceCandidate(candidate)
            if (candidate.candidate) applied++
        } catch {
            if (!signal.aborted) fail(`отклонён кандидат на стороне ${id}`)
        }
    }

    function receive(candidate) {
        if (ready) apply(candidate)
        else pending.push(candidate)
    }

    function sendTo(peer) {
        pc.addEventListener('icecandidate', ({ candidate }) => {
            if (!candidate) return
            if (candidate.candidate) collected++
            peer.receive(candidate)
        }, { signal })
    }

    async function setRemote(description) {
        await pc.setRemoteDescription(description)
        signal.throwIfAborted()
        ready = true
        for (const candidate of pending) apply(candidate)
        pending.length = 0
    }

    function status() {
        const open = Number(events.readyState === 'open') + Number(snapshots.readyState === 'open')
        return `${id} (сбор ${pc.iceGatheringState}, ICE ${pc.iceConnectionState}, связь ${pc.connectionState}, `
            + `собрано ${collected}, применено ${applied}, каналы ${open}/2, icecandidateerror ${[...codes].join(',') || '—'})`
    }

    return { pc, events, snapshots, sendTo, receive, setRemote, status }
}

export async function connectTurnPair(offerer, answerer, stop) {
    const controller = new AbortController()
    const { signal } = controller
    let stage = 'offer'
    let fail
    const failure = new Promise((_, reject) => {
        fail = reason => {
            const error = new TurnRoomError('connection')
            error.message += `. Причина — ${reason}`
            reject(error)
        }
    })
    const left = observeSide(offerer, signal, fail)
    const right = observeSide(answerer, signal, fail)

    async function negotiate() {
        left.sendTo(right)
        right.sendTo(left)
        // Исходные SDP ещё не содержат кандидатов. Передаём их отдельно с начала сбора.
        const offer = await left.pc.createOffer()
        signal.throwIfAborted()
        await left.pc.setLocalDescription(offer)
        signal.throwIfAborted()
        stage = 'установка offer'
        await right.setRemote(offer)
        stage = 'answer'
        const answer = await right.pc.createAnswer()
        signal.throwIfAborted()
        await right.pc.setLocalDescription(answer)
        signal.throwIfAborted()
        stage = 'установка answer'
        await left.setRemote(answer)
        stage = 'открытие каналов'
        await Promise.all([
            waitForOpen(left.events), waitForOpen(right.events),
            waitForOpen(left.snapshots), waitForOpen(right.snapshots)
        ])
    }

    const timer = setTimeout(() => fail('таймаут'), connectionTimeoutMs)
    stop.addEventListener('abort', () => fail('остановка комнаты'), { signal })
    try {
        stop.throwIfAborted()
        await Promise.race([negotiate(), failure])
    } catch (cause) {
        // Сообщения браузера, SDP, адреса и параметры TURN не должны попадать в отчёт.
        const error = cause instanceof TurnRoomError ? cause : new TurnRoomError('connection')
        error.message += `. Пара ${offerer.id}–${answerer.id}, этап ${stage}. ${left.status()}. ${right.status()}`
        throw error
    } finally {
        clearTimeout(timer)
        controller.abort()
    }
}
