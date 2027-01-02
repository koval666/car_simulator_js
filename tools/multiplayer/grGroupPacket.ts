import { driveRoute } from '../../src/multiplayer/availability'
import { allowsVehicle } from '../../src/world/tracks/access'
import type { DriverProfile } from '../../src/profile'
import {
    pairIndex, slots, trioSlots, type GroupCallbacks, type GroupChannel,
    type GroupSignal, type GroupSlot, type GroupSnapshot,
} from '../../src/multiplayer/groupTypes'
import type { Response } from '../../src/multiplayer/types'
import { startChannel, type ChannelTraffic, type Endpoint, type RoomConnection, type Tunnel } from './grChannel'
import { readTrackPacket, writeTrackPacket } from './grChannelPacket'

import { forwardBytes, headerBytes, snapshotBytesFor } from './grRoomPackets.js'

const groupVersion = 5
const frequencies = [2, 5, 15, 30, 60]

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

function valid(snapshot: GroupSnapshot, limit: number) {
    return snapshot.slot < limit && snapshot.host < limit && frequencies.includes(snapshot.hz)
        && identifier(snapshot.occupant) && identifier(snapshot.epoch)
        && identifier(snapshot.wheelMotion) && snapshot.wheelMotion < 2 ** 28
        && identifier(snapshot.flags) && snapshot.flags < 2 ** limit
        && (!snapshot.paused || (snapshot.slot === snapshot.host && !snapshot.flags))
        && snapshot.generations.length === limit && snapshot.generation === snapshot.generations[snapshot.slot]
}

function writeGroupPacket(packet: DataView,
    snapshot: GroupSnapshot,
    recipient: GroupSlot,
    seats: GroupSlot[]) {

    if (!valid(snapshot, seats.length)) return false
    const base = { ...snapshot, flags: snapshot.wheelMotion >>> 20, peerGeneration: snapshot.occupant }
    if (!writeTrackPacket(packet, base, groupVersion)) return false
    packet.setUint32(84, snapshot.epoch)
    packet.setUint32(88, snapshot.slot << 28 | snapshot.host << 24
        | frequencies.indexOf(snapshot.hz) << 21 | Number(snapshot.paused) << 20
        | (snapshot.wheelMotion & 0xfffff))
    packet.setUint16(92, snapshot.flags)
    if (packet.byteLength === forwardBytes) {
        if (snapshot.slot === snapshot.host || !identifier(snapshot.generations[recipient])) return false
        packet.setUint32(headerBytes, snapshot.generations[recipient])
        return true
    }

    const row = snapshot.slot === snapshot.host ? recipient : snapshot.slot
    let offset = headerBytes
    for (const i of seats) {
        if (i !== snapshot.slot) {
            if (!identifier(snapshot.generations[i])) return false
            packet.setUint32(offset, snapshot.generations[i])
            offset += 4
        }
        if (i !== row) {
            const grant = snapshot.grants[pairIndex(row, i)]
            if (!identifier(grant)) return false
            packet.setUint32(offset, grant)
            offset += 4
        }
    }
    return true
}

function readGroupPacket(packet: DataView, recipient: GroupSlot, seats: GroupSlot[]) {
    const base = readTrackPacket(packet, groupVersion)
    if (!base) return null
    const header = packet.getUint32(88)
    const slot = seats[header >>> 28]
    const host = seats[(header >>> 24) & 15]
    if (slot === undefined || host === undefined || slot === recipient) return null
    const forwarded = packet.byteLength === forwardBytes
    if (forwarded && slot === host) return null
    const generations = seats.map(() => 0)
    const grants: number[] = []
    generations[slot] = base.generation
    if (forwarded) {
        generations[recipient] = packet.getUint32(headerBytes)
    } else {
        const row = slot === host ? recipient : slot
        let offset = headerBytes
        for (const i of seats) {
            if (i !== slot) {
                generations[i] = packet.getUint32(offset)
                offset += 4
            }
            if (i !== row) {
                grants[pairIndex(row, i)] = packet.getUint32(offset)
                offset += 4
            }
        }
    }

    const snapshot: GroupSnapshot = {
        ...base, slot, host, generations, grants, forwarded,
        epoch: packet.getUint32(84), occupant: base.peerGeneration, hz: frequencies[(header >>> 21) & 7],
        paused: !!(header & (1 << 20)), flags: packet.getUint16(92),
        wheelMotion: (base.flags << 20) | (header & 0xfffff),
    }
    return valid(snapshot, seats.length) ? snapshot : null
}

type RoomLink = Partial<RoomConnection> & {
    limit?: number
    relay?: boolean
    endpoint?: Endpoint
    tunnel?: Tunnel
    traffic?: ChannelTraffic
    onTransit?(data: ArrayBuffer): void
    onRoom?(message: unknown): void
    onProfile?(profile: DriverProfile): void
}
type Channel = GroupChannel & {
    expire(): void
    sendRoom(payload: unknown): boolean
    sendTransit(packet: Uint8Array<ArrayBuffer>): boolean
    sendSnapshots(host: GroupSnapshot, snapshots: GroupSnapshot[]): number
}

export function startGroupChannel(options: GroupCallbacks & RoomLink): Channel {
    const { slot, peer, room, track, limit = trioSlots.length, relay = false } = options
    const role = slot < peer ? 'host' : 'guest'
    const route = driveRoute(track, `${Math.min(slot, peer)}-${Math.max(slot, peer)}:${room}`)
    const seats = slots.slice(0, limit)
    const snapshotBytes = snapshotBytesFor(seats.length)

    return startChannel<GroupSnapshot, GroupSignal>({ ...options, profiles: true, role, room: route }, {
        invitation: `group-v${groupVersion}:`,
        peerClock: true,
        batch: relay,
        queueLimit: relay ? snapshotBytes + (seats.length - 2) * forwardBytes : undefined,
        forwardBytes: relay ? forwardBytes : undefined,
        snapshotBytes,
        writeSnapshot(packet, snapshot) {
            if (!relay && snapshot.slot !== slot) return false
            return allowsVehicle(track, snapshot.vehicleId) && writeGroupPacket(packet, snapshot, peer, seats)
        },
        readSnapshot(data) {
            if (!(data instanceof ArrayBuffer)) return null
            if (data.byteLength !== snapshotBytes && (!relay || data.byteLength !== forwardBytes)) return null
            const snapshot = readGroupPacket(new DataView(data), slot, seats)
            if (!snapshot || !allowsVehicle(track, snapshot.vehicleId)) return null
            return relay || snapshot.slot === peer ? snapshot : null
        },
        isDriveEvent(value): value is GroupSignal {
            const event = value as GroupSignal
            if (!event || !seats.includes(event.slot) || event.slot === slot) return false
            if (!relay && event.slot !== peer) return false
            if (event.type === 'transfer') return !relay && peer !== 0
            if (event.type === 'stop') return identifier(event.generation) && event.generation > 0
            return event.type === 'impact' && event.slot === peer && event.recipient === slot
                && identifier(event.decision) && event.decision > 0 && Number.isFinite(event.time)
                && identifier(event.generation) && identifier(event.hostGeneration) && response(event.change)
                && Array.isArray(event.contacts) && event.contacts.length > 0 && event.contacts.length < seats.length
                && event.contacts.every(hit => !!hit && seats.includes(hit.peer) && hit.peer !== slot
                    && identifier(hit.generation) && identifier(hit.grant) && hit.grant > 0
                    && typeof hit.started === 'boolean' && (event.contacts.length === 1 || response(hit.single!)))
                && new Set(event.contacts.map(hit => hit.peer)).size === event.contacts.length
        },
    })
}
