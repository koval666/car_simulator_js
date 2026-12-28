import { vehicles } from '../../src/vehicle/catalog'
import { allowsVehicle } from '../../src/world/tracks/access'
import { isDriveEvent, type DriveSnapshot } from './grDriveTypes'
import type { DriveEvent as TrackEvent, DriveSnapshot as TrackSnapshot } from '../../src/multiplayer/types'

const flatBytes = 64
const trackBytes = 84

function uint32(value: number) {
    return Number.isInteger(value) && value >= 0 && value <= 0xffffffff
}

function valid(snapshot: DriveSnapshot) {
    const { generation, sequence, step, flags, decision, peerGeneration, time, x, z, yaw, vx, vz, spin } = snapshot
    return uint32(generation) && generation > 0 && uint32(sequence) && sequence > 0 && uint32(step) && step > 0
        && uint32(flags) && flags <= 255 && uint32(decision) && uint32(peerGeneration)
        && time > 0 && time < Number.MAX_SAFE_INTEGER && Math.abs(x) <= 1e6 && Math.abs(z) <= 1e6
        && Math.abs(yaw) <= Math.fround(Math.PI) && Math.abs(vx) <= 200 && Math.abs(vz) <= 200 && Math.abs(spin) <= 200
}

function writeBase(packet: DataView, snapshot: DriveSnapshot, version: number) {
    if (!valid(snapshot)) return false
    packet.setUint16(0, version)
    packet.setUint8(2, snapshot.flags)
    packet.setUint32(4, snapshot.generation)
    packet.setUint32(8, snapshot.sequence)
    packet.setUint32(12, snapshot.step)
    packet.setFloat32(16, snapshot.spin)
    packet.setUint32(20, snapshot.decision)
    packet.setUint32(24, snapshot.peerGeneration)
    packet.setFloat32(28, snapshot.yaw)
    packet.setFloat64(32, snapshot.time)
    packet.setFloat64(40, snapshot.x)
    packet.setFloat64(48, snapshot.z)
    packet.setFloat32(56, snapshot.vx)
    packet.setFloat32(60, snapshot.vz)
    return true
}

function readBase(packet: DataView): DriveSnapshot | null {
    const snapshot = {
        generation: packet.getUint32(4),
        sequence: packet.getUint32(8),
        step: packet.getUint32(12),
        flags: packet.getUint8(2),
        spin: packet.getFloat32(16),
        decision: packet.getUint32(20),
        peerGeneration: packet.getUint32(24),
        yaw: packet.getFloat32(28),
        time: packet.getFloat64(32),
        x: packet.getFloat64(40),
        z: packet.getFloat64(48),
        vx: packet.getFloat32(56),
        vz: packet.getFloat32(60),
    }
    return valid(snapshot) ? snapshot : null
}

export const flatProtocol = {
    invitation: 'gr86-pair-v1:',
    snapshotBytes: flatBytes,
    isDriveEvent,
    writeSnapshot(packet: DataView, snapshot: DriveSnapshot) {
        return writeBase(packet, snapshot, 1)
    },
    readSnapshot(data: unknown) {
        if (!(data instanceof ArrayBuffer) || data.byteLength !== flatBytes) return null
        const packet = new DataView(data)
        if (packet.getUint16(0) !== 1 || packet.getUint8(3)) return null
        return readBase(packet)
    }
}

function bounded(value: number, limit: number) {
    return Number.isFinite(value) && Math.abs(value) <= limit
}

function spatial(state: Pick<TrackSnapshot, 'y' | 'vy' | 'pitch' | 'roll'>) {
    return bounded(state.y, 1e6) && bounded(state.vy, 200)
        && bounded(state.pitch, Math.fround(Math.PI)) && bounded(state.roll, Math.fround(Math.PI))
}

function validTrack(snapshot: TrackSnapshot) {
    return spatial(snapshot) && bounded(snapshot.steer, Math.fround(Math.PI))
        && typeof snapshot.brake === 'boolean'
}

function isTrackEvent(value: unknown): value is TrackEvent {
    if (!isDriveEvent(value)) return false
    const event = value as TrackEvent
    if (event.type === 'claim') return spatial(event) && vehicles.some(vehicle => vehicle.id === event.vehicleId)
    if (event.type === 'decision') return bounded(event.change.y, 3) && bounded(event.change.vy, 200)
    return true
}

export function trackProtocol(track: string) {
    return {
        invitation: 'drive-v3:',
        snapshotBytes: trackBytes,
        isDriveEvent(value: unknown): value is TrackEvent {
            return isTrackEvent(value) && (value.type !== 'claim' || allowsVehicle(track, value.vehicleId))
        },
        writeSnapshot(packet: DataView, snapshot: TrackSnapshot) {
            return allowsVehicle(track, snapshot.vehicleId) && writeTrackPacket(packet, snapshot, 3)
        },
        readSnapshot(data: unknown): TrackSnapshot | null {
            if (!(data instanceof ArrayBuffer) || data.byteLength !== trackBytes) return null
            const snapshot = readTrackPacket(new DataView(data), 3)
            return snapshot && allowsVehicle(track, snapshot.vehicleId) ? snapshot : null
        }
    }
}

export function writeTrackPacket(packet: DataView, snapshot: TrackSnapshot, version: number) {
    const model = vehicles.findIndex(vehicle => vehicle.id === snapshot.vehicleId)
    if (model < 0 || model > 127 || !validTrack(snapshot) || !writeBase(packet, snapshot, version)) return false
    packet.setUint8(3, model << 1 | Number(snapshot.brake))
    packet.setFloat32(64, snapshot.y)
    packet.setFloat32(68, snapshot.vy)
    packet.setFloat32(72, snapshot.pitch)
    packet.setFloat32(76, snapshot.roll)
    packet.setFloat32(80, snapshot.steer)
    return true
}

export function readTrackPacket(packet: DataView, version: number): TrackSnapshot | null {
    const vehicle = vehicles[packet.getUint8(3) >>> 1]
    if (packet.getUint16(0) !== version || !vehicle) return null
    const base = readBase(packet)
    if (!base) return null

    const snapshot = {
        ...base, vehicleId: vehicle.id, brake: !!(packet.getUint8(3) & 1),
        y: packet.getFloat32(64),
        vy: packet.getFloat32(68),
        pitch: packet.getFloat32(72),
        roll: packet.getFloat32(76),
        steer: packet.getFloat32(80)
    }
    return validTrack(snapshot) ? snapshot : null
}
