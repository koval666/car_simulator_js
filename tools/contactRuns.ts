import { Dynamics, type Command } from '../src/physics/dynamics'
import { coupe } from '../src/vehicle/coupe'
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
    rampSeconds = 0,
    untilStopped = false) {

    const command = { ...coast, ...input }
    const [left, right] = car.wheels
    const initialZ = car.center.z
    const initialTemperature = Math.max(...car.wheels.map(wheel => wheel.tire.temperature))
    const target = command.steering
    let steps = 0
    let fx = 0, fy = 0, steering = 0, patch = 0
    let peakSteering = 0, peakPatch = 0, peakYawRate = 0
    let slip = 0, looseSlip = 0, gravelShare = 0, mixedSteps = 0, rightFx = 0
    let minLoad = Infinity, maxLoad = 0, maxTravel = 0, unloadedSteps = 0
    let meanLoad = 0, loadVariation = 0, curbSteps = 0

    while (steps < Math.round(seconds / dt)) {
        steps++
        if (rampSeconds) command.steering = target * Math.min(1, steps * dt / rampSeconds)
        car.step(dt, command)
        for (const wheel of car.wheels) {
            fx += wheel.fx
            fy += wheel.fy
            slip += wheel.work.slip
            looseSlip += wheel.work.looseSlip
        }

        const moment = left.patchMoment + right.patchMoment
        patch += moment
        steering += car.steeringTorque.totalNm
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
        meanSteeringNm: steering / steps, peakAbsSteeringNm: peakSteering, endSteeringNm: car.steeringTorque.totalNm,
        meanFrontPatchNm: patch / steps, peakAbsFrontPatchNm: peakPatch,
        slipJ: slip, looseSlipJ: looseSlip,
        maxTempChangeC: Math.max(...car.wheels.map(wheel => wheel.tire.temperature)) - initialTemperature,
        minLeftFrontN: minLoad, maxLeftFrontN: maxLoad, maxLeftFrontTravelMm: maxTravel * 1000,
        leftFrontLoadStdN: Math.sqrt(loadVariation / steps),
        leftFrontCurbMs: curbSteps * dt * 1000,
        leftFrontAirMs: unloadedSteps * dt * 1000, meanRightFrontFxN: rightFx / steps,
        meanRightFrontGravelShare: gravelShare / steps, rightFrontMixedMs: mixedSteps * dt * 1000,
    }
}

export function measureRuns() {
    const parking = start(0)
    const turn = start(80)
    const braking = { brake: .7 }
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
    }
}
