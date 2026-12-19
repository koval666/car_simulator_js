import { Quaternion, Vector3 } from 'three'
import { sprungCenter } from './coupe'
import { stepsPerSecond } from './clock'
import type { Command, Dynamics } from './dynamics'
import type { Pose } from './poses'

export function capturePose(car: Dynamics, command?: Command) {
    const position = new Vector3().fromArray(sprungCenter).negate().applyQuaternion(car.orientation).add(car.center)
    return {
        steering: command?.steering ?? 0,
        brake: command?.brake ?? 0,
        rpm: car.drive.omega * 30 / Math.PI,
        orientation: car.orientation.toArray(),
        position: position.toArray(),
        wheels: car.wheels.map(w => ({
            camber: w.camber, travel: w.travel, load: w.load,
            normalX: w.patch.normal.x, normalY: w.patch.normal.y, normalZ: w.patch.normal.z,
            pressureY: w.patch.pressureCenter.y, pressureX: w.patch.pressureCenter.x,
            pressureZ: w.patch.pressureCenter.z,
            steer: w.steer, spin: w.spin, fx: w.fx, fy: w.fy
        }))
    }
}

export type PoseData = ReturnType<typeof capturePose>

export function restorePose(data: PoseData): Pose {
    return {
        ...data,
        position: new Vector3().fromArray(data.position),
        orientation: new Quaternion().fromArray(data.orientation)
    }
}

export function captureInstruments(car: Dynamics, handbrake: number, diagnostics: boolean) {
    const { drive } = car
    return {
        speed: car.speed, linear: car.linear.toArray(), center: car.center.toArray(),
        roll: car.roll, yawRate: car.angular.y, handbrake,
        absActive: car.absActive, tcActive: car.tcActive,
        drive: {
            gear: drive.gear, omega: drive.omega, stalled: drive.stalled,
            cranking: drive.cranking, canStartEngine: drive.canStartEngine,
            clutchSlip: drive.clutchSlip, lockingTorque: drive.lockingTorque
        },
        arms: car.wheels.map(w => w.arm.toArray()),
        wheels: diagnostics ? car.wheels.map(w => ({
            omega: w.omega, driveTorque: w.driveTorque, brakeTorque: w.brakeTorque,
            patchMoment: w.patchMoment, camber: w.camber, travel: w.travel,
            load: w.load, utilization: w.utilization, deflection: w.deflection,
            tire: { temperature: w.tire.temperature, pressure: w.tire.pressure, wear: w.tire.wear },
            contacts: w.traction.map((part, i) => ({
                load: w.patch.samples[i].load, appliedLoad: part.appliedLoad,
                fx: part.impulseX * stepsPerSecond, fy: part.impulseY * stepsPerSecond,
                capacity: part.capacity, slipRatio: part.slipRatio, slipAngle: part.slipAngle
            }))
        })) : undefined
    }
}

export type Instruments = ReturnType<typeof captureInstruments>
