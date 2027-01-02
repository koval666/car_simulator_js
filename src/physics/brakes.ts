import { vehicleProfile } from '../vehicle/coupe'
import { prepareCurve } from '../vehicle/curve'
import type { BrakeThermal } from '../vehicle/profile'
import { ambientTemperature } from './environment'

const { brakes } = vehicleProfile

function prepareThermal(model: BrakeThermal) {
    return { ...model, performance: prepareCurve(model.performance) }
}

const frontThermal = brakes.thermal && prepareThermal(brakes.thermal.front)
const rearThermal = brakes.thermal && prepareThermal(brakes.thermal.rear)

export class WheelBrake {
    private readonly thermal: typeof frontThermal
    private readonly axleShare: number
    private readonly handbrakeTorque: number
    private serviceShare = 0
    private performanceSteps = 0
    private sampledPerformance = 1
    temperature = ambientTemperature

    constructor(front: boolean, frontBias = brakes.frontShare) {
        this.thermal = front ? frontThermal : rearThermal
        this.axleShare = front ? frontBias : 1 - frontBias
        this.handbrakeTorque = front ? 0 : brakes.handbrakePerWheel
    }

    prepareLimit(brake: number, handbrake: number) {
        const service = brakes.torque * brake * this.axleShare / 2
        const parking = this.handbrakeTorque * handbrake
        if (!this.thermal) return service + parking

        if (!this.performanceSteps) {
            this.sampledPerformance = this.thermal.performance(this.temperature)
            this.performanceSteps = 8
        }
        this.performanceSteps--
        const adjusted = service * this.sampledPerformance
        const limit = adjusted + parking
        this.serviceShare = limit > 0 ? adjusted / limit : 0
        return limit
    }

    finishStep(torque: number, omega: number, speed: number, dt: number) {
        const model = this.thermal
        if (!model) return

        const powerKW = Math.max(0, -torque * omega) * this.serviceShare / 1000
        const cooling = model.coolTransfer * (1 + model.coolSpeedFactor * speed * 3.6)
        const heat = model.torqueK * powerKW
        this.temperature += (heat - cooling * (this.temperature - ambientTemperature)) * dt
    }
}
