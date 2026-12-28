import { coupe, gravity, verticalRate, type wheelAxles } from '../../vehicle/coupe'
import { ambientTemperature } from '../environment'
import { longitudinalSlipRatio } from './traction'

const rollingSlipThreshold = 20
const atmosphere = 101.325
const referenceLoad = coupe.mass * gravity / 4
const heatCapacity = 7500
const wearEnergy = 60e6

export class Tire {
    private readonly coldPressure: number
    private readonly absoluteColdPressure: number
    temperature = ambientTemperature
    pressure: number
    wear = 0
    grip = 1
    stiffness = 1
    trailScale = 1

    rate: number
    lateralScale = 1
    stiffnessX = 70000
    stiffnessY = 55000
    relaxationX = .16
    relaxationY = .32
    camberGain = .08
    private distanceKm = 0

    constructor(private readonly axle: typeof wheelAxles[number], coldPressure = axle.tire.coldPressure) {
        this.coldPressure = coldPressure
        this.absoluteColdPressure = coldPressure + atmosphere
        this.pressure = coldPressure
        this.rate = verticalRate(axle.tire, coldPressure)
        if (axle.compound) {
            this.relaxationX = this.relaxationY = axle.compound.relaxationLength
            this.camberGain = axle.compound.camberGain
        }
    }

    prepare(load: number,
        camber: number,
        vx: number,
        vy: number,
        omega: number,
        rollingRadius: number) {

        const compound = this.axle.compound
        if (compound) {
            const rim = omega * rollingRadius
            const relativeLoad = load / compound.referenceLoad
            const speed = Math.hypot(vx, vy)
            const pressureGrip = Math.max(0, 1 - Math.abs(this.pressure - compound.idealPressure) * compound.pressureGrip)
            const camberGrip = Math.max(0, 1 - Math.abs(camber) * compound.camberLinear - camber ** 2 * compound.camberQuadratic)
            const speedGrip = 1 / (1 + speed * compound.speedSensitivity)
            const slip = Math.hypot(vx - rim, vy) / Math.max(1, Math.abs(vx), Math.abs(rim))
            const excess = Math.max(0, slip - compound.limitSlip)
            const sliding = compound.falloffLevel + (1 - compound.falloffLevel) * Math.exp(-compound.falloffSpeed * excess)
            const grip = pressureGrip * camberGrip * speedGrip * sliding * compound.temperatureGrip(this.temperature)
                * compound.wearGrip(this.distanceKm)
            const longitudinal = compound.gripX * relativeLoad ** (compound.loadExponentX - 1)
            const lateral = compound.gripY * relativeLoad ** (compound.loadExponentY - 1)
            this.grip = grip * longitudinal
            this.lateralScale = longitudinal / lateral
            this.stiffnessX = 3 * load * longitudinal / compound.limitSlip
            this.stiffnessY = 3 * load * lateral / compound.limitSlip
            this.trailScale = Math.min(1.4, Math.sqrt(relativeLoad * compound.idealPressure / this.pressure))

            const pressureRatio = compound.idealPressure / this.pressure
            const pressureGain = Math.max(0, 1 + compound.rollingPressureGain * (pressureRatio - 1))
            const base = this.axle.tire.rollingResistance + compound.rollingPerOmegaSquared * omega ** 2
            if (compound.rollingFlexGain !== undefined) {
                const baseMoment = load * Math.max(0, pressureGain * base * this.axle.tire.radius)
                if (Math.abs(omega) < rollingSlipThreshold) return baseMoment

                const limit = compound.limitSlip * (1 + compound.rollingFlexGain * (relativeLoad - 1))
                if (!(limit > 0) || !Number.isFinite(limit)) return baseMoment

                const longitudinalSlip = longitudinalSlipRatio(rim, vx)
                const lateralSlip = vy / Math.max(.1, Math.abs(vx)) + compound.camberGain * camber
                const normalizedSlip = Math.min(1, Math.hypot(longitudinalSlip, lateralSlip) / limit)
                return baseMoment * Math.max(0, 1 + compound.rollingSlip * pressureGain * normalizedSlip)
            }

            const lateralSlip = vy / Math.max(1, speed)
            const lateralResistance = compound.rollingSlip * lateralSlip ** 2
            return load * Math.max(0, pressureGain * base * this.axle.tire.radius + lateralResistance * rollingRadius)
        }

        const relativeLoad = load / referenceLoad
        const pressureError = (this.pressure - 250) / 100
        const pressureGrip = 1 / (1 + .18 * pressureError ** 2)
        const temperatureError = (this.temperature - 65) / 80
        const temperatureGrip = Math.max(.65, 1.04 - .12 * temperatureError ** 2)
        const loadGrip = (0.35 + .65 * relativeLoad) ** -.18
        this.grip = loadGrip * pressureGrip * temperatureGrip * (1 - .30 * this.wear)
        this.stiffness = relativeLoad ** .8 * Math.sqrt(pressureGrip)
        this.trailScale = Math.min(1.4, Math.sqrt(relativeLoad * 250 / this.pressure))
        return this.axle.tire.rollingResistance * load * rollingRadius
    }

    update(slipWork: number, rollingWork: number, speed: number, dt: number, loaded: boolean) {
        const cooling = (22 + 2.5 * speed) * (this.temperature - ambientTemperature) * dt
        const heat = .65 * slipWork + .45 * rollingWork
        this.temperature = Math.min(200, this.temperature + (heat - cooling) / heatCapacity)

        const compound = this.axle.compound
        if (compound) {
            if (loaded) this.distanceKm += speed * dt / 1000
            this.wear = Math.min(1, this.distanceKm / compound.wear.at(-1)![0])
        } else {
            const overheating = Math.max(0, this.temperature - 90)
            this.wear = Math.min(1, this.wear + slipWork * (1 + overheating / 40) / wearEnergy)
        }
        const temperatureRise = this.temperature - ambientTemperature
        const gasRise = compound ? temperatureRise : .55 * temperatureRise
        this.pressure = this.coldPressure + this.absoluteColdPressure * gasRise / (ambientTemperature + 273.15)
        if (compound) this.rate = verticalRate(this.axle.tire, this.pressure)
    }
}
