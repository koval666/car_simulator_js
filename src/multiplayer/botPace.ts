import { prepareCurve } from '../vehicle/curve.ts'
import type { TireProfile, VehicleProfile, Wing } from '../vehicle/profile'

export const botSpeedLimit = 70
const speedStep = .25
const cornerGrip = .9
const gravity = 9.81
const airDensity = 1.225

function prepareDrive({ engine, transmission, front, rear }: VehicleProfile) {
    const torque = prepareCurve(engine.torque)
    const { frontShare, finalDrive, efficiency, clutchCapacity } = transmission
    const wheelRatio = frontShare / front.tire.radius + (1 - frontShare) / rear.tire.radius
    const ratios = transmission.gearRatios.map(gear => gear * finalDrive * wheelRatio)
    const turbos = engine.turbos.map(turbo => ({
        limit: Math.min(turbo.maxBoost * turbo.adjustment, turbo.wastegate || turbo.maxBoost),
        referenceRpm: turbo.referenceRpm
    }))

    return (speed: number) => {
        let best = 0
        for (const ratio of ratios) {
            const rpm = Math.max(engine.idleRpm, speed * ratio * 30 / Math.PI)
            if (rpm > engine.revLimit) continue
            let boost = 0
            for (const turbo of turbos) boost += turbo.limit * Math.min(1, rpm / turbo.referenceRpm)
            const output = Math.min(clutchCapacity, torque(rpm) * (1 + boost))
            best = Math.max(best, output * ratio * efficiency)
        }
        return best
    }
}

function prepareWing(wing: Wing, body: VehicleProfile['body']) {
    const clearance = Math.max(0, body.massCenterHeight + wing.position[1])
    const dragArea = wing.area * (wing.heightDrag ? prepareCurve(wing.heightDrag)(clearance) : 1)
    const liftArea = wing.area * (wing.heightLift ? prepareCurve(wing.heightLift)(clearance) : 1)
    const drag = prepareCurve(wing.drag)
    const lift = prepareCurve(wing.lift)
    const pitch = (body.pose?.pitch ?? 0) * 180 / Math.PI
    const frontShare = body.frontWeightShare - wing.position[2] / body.wheelbase
    const controllers = wing.controllers.map(control => ({ ...control, evaluate: prepareCurve(control.curve) }))

    return (speed: number) => {
        let angle = wing.angle
        for (const control of controllers) {
            const input = control.input === 'speed' ? speed : control.input === 'throttle' ? 1 : 0
            const target = control.evaluate(input)
            const adjusted = control.operation === 'add' ? angle + target : angle * target
            angle = Math.max(control.minAngle, Math.min(control.maxAngle, adjusted))
        }
        const downforce = liftArea * lift(angle + pitch)
        return {
            drag: dragArea * Math.max(0, drag(angle + pitch)),
            front: downforce * frontShare, rear: downforce * (1 - frontShare)
        }
    }
}

function axleGrip(tire: TireProfile, load: number, speed: number) {
    const compound = tire.compound
    const rolling = load * Math.max(0, tire.rollingResistance + (compound?.rollingSpeed ?? 0) * speed ** 2)
    if (!compound) return { x: load, y: load, rolling }

    const relativeLoad = load / (2 * compound.referenceLoad)
    const effectiveLoad = load / (1 + speed * compound.speedSensitivity)
    return {
        x: effectiveLoad * compound.gripX * relativeLoad ** (compound.loadExponentX - 1),
        y: effectiveLoad * compound.gripY * relativeLoad ** (compound.loadExponentY - 1),
        rolling
    }
}

function prepareLimits(vehicle: VehicleProfile) {
    const { body, front, rear, brakes, transmission } = vehicle
    const { mass, frontWeightShare } = body
    const drive = prepareDrive(vehicle)
    const wings = vehicle.wings.map(wing => prepareWing(wing, body))
    const frontBrake = brakes.torque * brakes.frontShare / front.tire.radius
    const rearBrake = brakes.torque * (1 - brakes.frontShare) / rear.tire.radius
    const loadTransfer = body.massCenterHeight / body.wheelbase

    return Array.from({ length: botSpeedLimit / speedStep + 1 }, (_, i) => {
        const speed = i * speedStep
        const pressure = .5 * airDensity * speed ** 2
        let drag = pressure * vehicle.dragArea
        let frontLoad = mass * gravity * frontWeightShare
        let rearLoad = mass * gravity * (1 - frontWeightShare)
        for (const wing of wings) {
            const aero = wing(speed)
            drag += pressure * aero.drag
            frontLoad += pressure * aero.front
            rearLoad += pressure * aero.rear
        }
        frontLoad = Math.max(1, frontLoad)
        rearLoad = Math.max(1, rearLoad)
        const f = axleGrip(front.tire, frontLoad, speed)
        const r = axleGrip(rear.tire, rearLoad, speed)
        const frontTransfer = loadTransfer * f.x / frontLoad
        const rearTransfer = loadTransfer * r.x / rearLoad
        const frontDrive = transmission.frontShare > 0 ? f.x / (transmission.frontShare + frontTransfer) : Infinity
        const rearDrive = 1 - transmission.frontShare > rearTransfer
            ? r.x / (1 - transmission.frontShare - rearTransfer) : Infinity
        const brakeForce = Math.min(frontBrake, f.x) + Math.min(rearBrake, r.x)
        const braking = Math.min(frontBrake, f.x + frontTransfer * brakeForce)
            + Math.min(rearBrake, Math.max(0, r.x - rearTransfer * brakeForce))

        return {
            speed,
            drive: drive(speed) / mass,
            traction: Math.min(frontDrive, rearDrive, f.x + r.x) / mass,
            lateral: Math.min(f.y / frontWeightShare, r.y / (1 - frontWeightShare)) / mass,
            braking: braking / mass,
            drag: drag / mass,
            rolling: (f.rolling + r.rolling) / mass
        }
    })
}

export class BotPace {
    private readonly limits: ReturnType<typeof prepareLimits>
    private readonly topIndex: number

    constructor(vehicle: VehicleProfile) {
        this.limits = prepareLimits(vehicle)
        for (const row of this.limits) {
            if (![row.drive, row.traction, row.lateral, row.braking, row.drag, row.rolling].every(Number.isFinite)) {
                throw new Error('Не удалось рассчитать силы AI для ' + vehicle.id + ' при ' + row.speed + ' м/с')
            }
        }
        this.topIndex = this.limits.length - 1
        while (this.topIndex > 0) {
            const row = this.limits[this.topIndex]
            if (Math.min(row.drive, row.traction) > row.drag + row.rolling) break
            this.topIndex--
        }
        if (!this.topIndex) throw new Error('Для расчёта темпа AI недостаточно тяги у ' + vehicle.id)
    }

    cornerSpeed(curvature: number) {
        let low = 0
        let high = this.topIndex + 1
        while (high - low > 1) {
            const mid = (low + high) >> 1
            const row = this.limits[mid]
            if (row.speed ** 2 * Math.abs(curvature) <= cornerGrip * row.lateral) low = mid
            else high = mid
        }
        return this.limits[low].speed
    }

    limitsAt(speed: number, curvature: number, dragReduction = 0) {
        const row = this.limits[Math.round(speed / speedStep)]
        const lateral = Math.min(cornerGrip, speed ** 2 * Math.abs(curvature) / row.lateral)
        const reserve = Math.sqrt(1 - lateral ** 2)
        return {
            acceleration: Math.min(row.drive, row.traction * reserve) - row.rolling - row.drag * (1 - dragReduction),
            braking: row.braking * reserve + row.drag + row.rolling
        }
    }
}
