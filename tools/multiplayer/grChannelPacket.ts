import type { DriveSnapshot } from './grDriveTypes'

export const snapshotBytes = 64
const version = 1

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

export function writeSnapshot(packet: DataView, snapshot: DriveSnapshot) {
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

export function readSnapshot(data: unknown): DriveSnapshot | null {
    if (!(data instanceof ArrayBuffer) || data.byteLength !== snapshotBytes) return null
    const packet = new DataView(data)
    if (packet.getUint16(0) !== version || packet.getUint8(3)) return null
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
