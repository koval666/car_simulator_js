import { coupe, gravity } from '../../vehicle/coupe'

const ambient = 20
const atmosphere = 101.325
const referenceLoad = coupe.mass * gravity / 4
const heatCapacity = 7500
const wearEnergy = 60e6

export class Tire {
    private readonly coldPressure: number
    temperature = ambient
    pressure: number
    wear = 0
    grip = 1
    stiffness = 1
    trailScale = 1

    constructor(coldPressure = 230) {
        this.coldPressure = coldPressure
        this.pressure = coldPressure
    }

    prepare(load: number) {
        const relativeLoad = load / referenceLoad
        const pressureError = (this.pressure - 250) / 100
        const pressureGrip = 1 / (1 + .18 * pressureError ** 2)
        const temperatureError = (this.temperature - 65) / 80
        const temperatureGrip = Math.max(.65, 1.04 - .12 * temperatureError ** 2)
        const loadGrip = (0.35 + .65 * relativeLoad) ** -.18
        this.grip = loadGrip * pressureGrip * temperatureGrip * (1 - .30 * this.wear)
        this.stiffness = relativeLoad ** .8 * Math.sqrt(pressureGrip)
        this.trailScale = Math.min(1.4, Math.sqrt(relativeLoad * 250 / this.pressure))
    }

    update(slipWork: number, rollingWork: number, speed: number, dt: number) {
        const cooling = (22 + 2.5 * speed) * (this.temperature - ambient) * dt
        const heat = .65 * slipWork + .45 * rollingWork
        this.temperature = Math.min(200, this.temperature + (heat - cooling) / heatCapacity)

        const overheating = Math.max(0, this.temperature - 90)
        this.wear = Math.min(1, this.wear + slipWork * (1 + overheating / 40) / wearEnergy)
        const gasRise = .55 * (this.temperature - ambient)
        this.pressure = this.coldPressure + (this.coldPressure + atmosphere) * gasRise / (ambient + 273.15)
    }
}
