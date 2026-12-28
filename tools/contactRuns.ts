import { Dynamics, type Command } from '../src/physics/dynamics'
import { coupe, halfPatchLength, halfPatchWidth, hubs, sprungCenter } from '../src/vehicle/coupe'
import { startLane } from '../src/world/parking/lanes'
import { parkingSurface } from '../src/world/parking/parking'
import type { Surface } from '../src/world/surface'
import { TrackSurface } from '../src/world/tracks/trackSurface'
import type { KerbProfile } from '../src/world/tracks/trackPackage'

declare const __TSUKUBA__: {
    data: number[]
    materials: { key: string, friction: number }[]
    kerbs: KerbProfile[]
}

const dt = 1 / 500
const coast: Command = { gear: 0, clutch: 1, brake: 0, throttle: 0, handbrake: 0, steering: 0 }
const asphalt = { material: 'asphalt', friction: 1 } as const
const gravel = { material: 'gravel', friction: .55 } as const

function gravelEdge(offset: number, slope = 0): Surface {
    return {
        heightAt: () => 0,
        contactAt(x, z, normal) {
            normal.set(0, 1, 0)
            const boundary = coupe.frontTrack / 2 + offset + slope * (z + 3)
            return z < -3 && x > boundary ? gravel : asphalt
        }
    }
}

function pointBump(lateral: number, longitudinal: number): Surface {
    const x0 = hubs[0][0] - sprungCenter[0] + lateral
    const z0 = hubs[0][2] - sprungCenter[2] + longitudinal
    const height = .002
    const radiusSquared = .02 ** 2

    function profile(x: number, z: number) {
        return Math.max(0, 1 - ((x - x0) ** 2 + (z - z0) ** 2) / radiusSquared)
    }

    return {
        staticContacts: true,
        heightAt: (x, z) => height * profile(x, z) ** 2,
        contactAt(x, z, normal) {
            const scale = 4 * height * profile(x, z) / radiusSquared
            normal.set((x - x0) * scale, 1, (z - z0) * scale).normalize()
            return asphalt
        }
    }
}

const { data, materials, kerbs } = __TSUKUBA__
const tsukuba = new TrackSurface(new Float32Array(data), materials, undefined, kerbs)

function startTsukuba() {
    const x = 49, z = -98.08
    const car = new Dynamics(0, tsukuba.heightAt(x, z), coupe.rollingResistance, undefined, { surface: tsukuba })
    car.startRolling(x, z, Math.atan2(1, .061), 72 / 3.6)
    return car
}

function start(speedKmh: number, surface?: Surface, z = 0, rollingResistance: number = coupe.rollingResistance) {
    const car = new Dynamics(0, 0, rollingResistance, undefined, surface && { surface })
    car.startRolling(0, z, 0, speedKmh / 3.6)
    return car
}

export function createDrive(surfaceMode: 'flat' | 'parking' | 'tsukuba' = 'flat'): () => number {
    const car = surfaceMode === 'tsukuba' ? startTsukuba() : start(72, surfaceMode === 'parking' ? parkingSurface : undefined)
    const command = surfaceMode === 'tsukuba' ? coast : { ...coast, gear: 3, clutch: 0, throttle: .23, steering: .035 }
    return () => {
        car.step(dt, command)
        return car.speed + car.steeringTorque.totalNm
    }
}

function measure(car: Dynamics,
    seconds: number,
    input: Partial<Command> = {},
    steering: number | ((seconds: number) => number) = 0,
    untilStopped = false) {

    const command = { ...coast, ...input }
    const [left, right] = car.wheels
    const initialZ = car.center.z
    const initialLeftTemperature = left.tire.temperature
    const initialTemperature = Math.max(...car.wheels.map(wheel => wheel.tire.temperature))
    const target = command.steering
    let steps = 0
    let fx = 0, fy = 0, steeringSum = 0, patch = 0
    let peakSteering = 0, peakPatch = 0, peakYawRate = 0
    let leftSlip = 0, rolling = 0
    let slip = 0, looseSlip = 0, gravelShare = 0, mixedSteps = 0, rightFx = 0
    let minLoad = Infinity, maxLoad = 0, maxTravel = 0, unloadedSteps = 0
    let meanLoad = 0, loadVariation = 0, curbSteps = 0

    while (steps < Math.round(seconds / dt)) {
        steps++
        if (typeof steering === 'function') command.steering = steering(steps * dt)
        else if (steering) command.steering = target * Math.min(1, steps * dt / steering)
        car.step(dt, command)
        for (const wheel of car.wheels) {
            fx += wheel.fx
            fy += wheel.fy
            rolling += wheel.rollingWork
            slip += wheel.work.slip
            looseSlip += wheel.work.looseSlip
        }

        const moment = left.patchMoment + right.patchMoment
        patch += moment
        steeringSum += car.steeringTorque.totalNm
        leftSlip += left.work.slip
        peakPatch = Math.max(peakPatch, Math.abs(moment))
        peakSteering = Math.max(peakSteering, Math.abs(car.steeringTorque.totalNm))
        peakYawRate = Math.max(peakYawRate, Math.abs(car.angular.y))
        minLoad = Math.min(minLoad, left.appliedLoad)
        maxLoad = Math.max(maxLoad, left.appliedLoad)
        maxTravel = Math.max(maxTravel, left.travel)
        const delta = left.appliedLoad - meanLoad
        meanLoad += delta / steps
        loadVariation += delta * (left.appliedLoad - meanLoad)
        if (left.work.curbShare > 0) curbSteps++
        if (!left.appliedLoad) unloadedSteps++
        gravelShare += right.work.gravelShare
        if (right.work.gravelShare > 0 && right.work.gravelShare < 1 - 1e-9) mixedSteps++
        rightFx += right.fx
        if (untilStopped && Math.abs(car.speed) < .1) break
    }

    return {
        durationS: steps * dt, endKmh: car.speed * 3.6, endXM: car.center.x, forwardZM: initialZ - car.center.z,
        peakAbsYawRadS: peakYawRate, endYawRadS: car.angular.y,
        meanSumFxN: fx / steps, meanSumFyN: fy / steps,
        meanSteeringNm: steeringSum / steps, peakAbsSteeringNm: peakSteering, endSteeringNm: car.steeringTorque.totalNm,
        meanFrontPatchNm: patch / steps, peakAbsFrontPatchNm: peakPatch,
        slipJ: slip, looseSlipJ: looseSlip, rollingJ: rolling, leftFrontSlipJ: leftSlip,
        leftFrontTempChangeC: left.tire.temperature - initialLeftTemperature,
        maxTempChangeC: Math.max(...car.wheels.map(wheel => wheel.tire.temperature)) - initialTemperature,
        minLeftFrontN: minLoad, maxLeftFrontN: maxLoad, maxLeftFrontTravelMm: maxTravel * 1000,
        leftFrontLoadStdN: Math.sqrt(loadVariation / steps),
        leftFrontCurbMs: curbSteps * dt * 1000,
        leftFrontAirMs: unloadedSteps * dt * 1000, meanRightFrontFxN: rightFx / steps,
        meanRightFrontGravelShare: gravelShare / steps, rightFrontMixedMs: mixedSteps * dt * 1000,
    }
}

function measurePoint(surface?: Surface) {
    const car = start(0, surface)
    const left = car.wheels[0]
    const raisedSupports = left.patch.samples.filter(part => part.ray.point.y > 1e-8).length
    return { raisedSupports, initialLeftFrontN: left.load, ...measure(car, .25) }
}

function measureReversal(speedKmh: number) {
    return measure(start(speedKmh), 2.4, {}, time => {
        const phase = time / .6
        if (phase <= 1) return .65 * phase
        if (phase <= 3) return .65 * (2 - phase)
        return .65 * (phase - 4)
    })
}

function measureCurbLane(index: number) {
    const car = new Dynamics(0, 0, 0, undefined, { surface: parkingSurface })
    startLane(car, index, 40)
    return measure(car, 2.2)
}

export function measureRuns() {
    const parking = start(0)
    const turn = start(80)
    const braking = { brake: .7 }
    const center = pointBump(0, 0)
    const corner = pointBump(-halfPatchWidth, -halfPatchLength)
    const circuit = startTsukuba()
    for (let i = 0; i < 200; i++) circuit.step(dt, coast)

    return {
        steerInPlace: measure(parking, 1, { steering: .65 }, 1),
        holdInPlace: measure(parking, .5, { steering: .65 }),
        acceleration: measure(start(40), 3, { gear: 2, clutch: 0, throttle: 1 }),
        braking: measure(start(100), 8, { brake: 1 }, 0, true),
        corner: measure(turn, 1.5, { steering: .095 }, .4),
        combined: measure(turn, .8, { ...braking, steering: .095 }),
        recovery: measure(turn, 1.5, { steering: .095 }),
        bump: measure(start(20, parkingSurface, -6, 0), .81),
        curb: measure(start(40, parkingSurface, -22, 0), .63),
        asphaltBraking: measure(start(72), .45, braking),
        gravelEdgeBraking: measure(start(72, gravelEdge(.03)), .45, braking),
        gravelOuterBraking: measure(start(72, gravelEdge(.07)), .45, braking),
        gravelInnerBraking: measure(start(72, gravelEdge(-.03)), .45, braking),
        gravelDiagonalBraking: measure(start(72, gravelEdge(.11, .035)), .45, braking),
        tsukubaCurb: measure(circuit, 1.6),
        pointFlat: measurePoint(),
        pointCenter: measurePoint(center),
        pointCorner: measurePoint(corner),
        passFlat: measure(start(5, undefined, .25, 0), .5),
        passCenter: measure(start(5, center, .25, 0), .5),
        passCorner: measure(start(5, corner, .25, 0), .5),
        reversal3: measureReversal(3),
        reversal8: measureReversal(8),
        curb60: measure(start(40, parkingSurface, -28, 0), .63),
        curbSkew: measureCurbLane(4),
        curbLeft: measureCurbLane(5),
    }
}
