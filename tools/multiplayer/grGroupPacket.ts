import { driveRoute } from '../../src/multiplayer/availability'
import type { DriverProfile } from '../../src/profile'
import type { GroupCallbacks, GroupChannel, GroupSignal, GroupSnapshot } from '../../src/multiplayer/groupTypes'
import type { Response } from '../../src/multiplayer/types'
import { startChannel, type Endpoint } from './grChannel'
import { readTrackPacket, trackProtocol } from './grChannelPacket'

const snapshotBytes = 104

function identifier(value: number) {
    return Number.isInteger(value) && value >= 0 && value <= 0xffffffff
}

function bounded(value: number, limit: number) {
    return Number.isFinite(value) && Math.abs(value) <= limit
}

function response(delta: Response) {
    return !!delta && bounded(delta.x, 3) && bounded(delta.y, 3) && bounded(delta.z, 3)
        && bounded(delta.vx, 200) && bounded(delta.vy, 200) && bounded(delta.vz, 200) && bounded(delta.spin, 200)
}

function triple<T>(values: T[], valid: (item: T) => boolean) {
    return Array.isArray(values) && values.length === 3 && values.every(valid)
}

function valid(snapshot: GroupSnapshot) {
    return snapshot.host <= 2 && snapshot.flags <= 15 && triple(snapshot.grants, identifier)
        && (!snapshot.paused || (snapshot.slot === snapshot.host && !snapshot.flags))
        && snapshot.generation === snapshot.generations[snapshot.slot] && triple(snapshot.generations, identifier)
}

type RoomLink = {
    endpoint?: Endpoint
    onRoom?(message: unknown): void
    onProfile?(profile: DriverProfile): void
}
type Channel = GroupChannel & { sendRoom(payload: unknown): void }

export function startGroupChannel(options: GroupCallbacks & RoomLink): Channel {
    const { slot, peer, room, track } = options
    const role = slot < peer ? 'host' : 'guest'
    const route = driveRoute(track, `${Math.min(slot, peer)}${Math.max(slot, peer)}:${room}`)

    return startChannel<GroupSnapshot, GroupSignal>({ ...options, profiles: true, role, room: route }, {
        invitation: 'gr86-group-v2:',
        peerClock: true,
        snapshotBytes,
        writeSnapshot(packet, snapshot) {
            if (snapshot.slot !== slot || !valid(snapshot)) return false
            const peerGeneration = snapshot.generations[(slot + 1) % 3]
            if (!trackProtocol.writeSnapshot(packet, { ...snapshot, peerGeneration })) return false
            packet.setUint32(84, snapshot.generations[(slot + 2) % 3])
            packet.setUint8(88, snapshot.host)
            packet.setUint8(89, Number(snapshot.paused))
            for (let i = 0; i < 3; i++) packet.setUint32(92 + 4 * i, snapshot.grants[i])
            packet.setUint8(90, slot)
            packet.setUint8(91, 2)
            return true
        },
        readSnapshot(data) {
            if (!(data instanceof ArrayBuffer) || data.byteLength !== snapshotBytes) return null
            const packet = new DataView(data)
            if (packet.getUint8(89) > 1 || packet.getUint8(90) !== peer || packet.getUint8(91) !== 2) return null
            const base = readTrackPacket(packet)
            if (!base) return null
            const generations = [0, 0, 0]
            generations[peer] = base.generation
            generations[(peer + 1) % 3] = base.peerGeneration
            generations[(peer + 2) % 3] = packet.getUint32(84)
            const host = packet.getUint8(88)
            if (host !== 0 && host !== 1 && host !== 2) return null
            const grants = [packet.getUint32(92), packet.getUint32(96), packet.getUint32(100)]
            const paused = !!packet.getUint8(89)
            const snapshot: GroupSnapshot = { ...base, slot: peer, host, paused, grants, generations }
            return valid(snapshot) ? snapshot : null
        },
        isDriveEvent(value): value is GroupSignal {
            const event = value as GroupSignal
            if (!event || event.slot !== peer) return false
            if (event.type === 'transfer') return peer !== 0
            if (event.type === 'stop') return identifier(event.generation) && event.generation > 0
            return event.type === 'impact' && identifier(event.decision) && event.decision > 0
                && Number.isFinite(event.time) && triple(event.generations, identifier) && triple(event.grants, identifier)
                && identifier(event.pairs) && event.pairs > 0 && event.pairs <= 7
                && identifier(event.started) && (event.started & event.pairs) === event.started
                && triple(event.changes, response) && Array.isArray(event.singles) && event.singles.length <= 3
                && event.singles.every(hit => !!hit && [1, 2, 4].includes(hit.pair) && (hit.pair & event.pairs)
                    && response(hit.first) && response(hit.second))
        },
    })
}
