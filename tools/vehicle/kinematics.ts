import type { Kinematics, Linkage, Point } from '../../src/vehicle/profile.ts'
import { sampleHub, createHubPose } from '../../src/vehicle/kinematics.ts'

type Rod = { fixed: Point, upright: Point, length: number }

type Geometry = {
    lowerFront: Rod
    lowerRear: Rod
    steering: Rod
    upper: { front: Rod, rear: Rod } | { top: Point, base: Point, slopeX: number, slopeZ: number }
}

function rod(fixed: Point, upright: Point): Rod {
    const length = Math.hypot(fixed[0] - upright[0], fixed[1] - upright[1], fixed[2] - upright[2])
    if (!(length > 0)) throw new Error('Нулевая или отрицательная длина тяги подвески')
    return { fixed, upright, length }
}

function strutTopInUpright(top: Point, travel: number, pose: number[]) {
    const [x, z, steer, camber, pitch] = pose
    const s = Math.sin(steer), c = Math.cos(steer)
    const sc = Math.sin(camber), cc = Math.cos(camber)
    const sp = Math.sin(pitch), cp = Math.cos(pitch)
    const dx = top[0] - x
    const dy = top[1] - travel
    const dz = -top[2] - z
    const right = c * dx - s * dz
    const back = s * dx + c * dz
    const y = sc * right + cc * dy
    const localX = cc * right - sc * dy
    const localY = cp * y + sp * back
    const localZ = sp * y - cp * back
    return [localX, localY, localZ]
}

function residuals(geometry: Geometry, travel: number, rack: number, pose: number[]) {
    const [x, z, steer, camber, pitch] = pose
    const s = Math.sin(steer), c = Math.cos(steer)
    const sc = Math.sin(camber), cc = Math.cos(camber)
    const sp = Math.sin(pitch), cp = Math.cos(pitch)
    function rodError({ fixed, upright, length }: Rod, shift = 0) {
        const [rx, ry, rz] = upright
        const y = ry * cp + rz * sp
        const back = ry * sp - rz * cp
        const right = cc * rx + sc * y
        const dx = x + c * right + s * back - fixed[0] - shift
        const dy = travel + cc * y - sc * rx - fixed[1]
        const dz = z + c * back - s * right + fixed[2]
        return Math.hypot(dx, dy, dz) - length
    }

    const { lowerFront, lowerRear, steering, upper } = geometry
    const errors = []
    if ('front' in upper) {
        errors.push(rodError(upper.front), rodError(upper.rear))
    } else {
        const { top, base, slopeX, slopeZ } = upper
        const [localX, localY, localZ] = strutTopInUpright(top, travel, pose)
        const height = localY - base[1]
        if (height <= 0) throw new Error('Нулевая или отрицательная высота стойки STRUT')
        errors.push(localX - base[0] - height * slopeX, localZ - base[2] - height * slopeZ)
    }
    errors.push(rodError(lowerFront), rodError(lowerRear), rodError(steering, rack))
    return errors
}

function solveCorrection(matrix: number[][], rhs: number[]) {
    for (let k = 0; k < 5; k++) {
        let pivot = k
        for (let i = k + 1; i < 5; i++) {
            if (Math.abs(matrix[i][k]) > Math.abs(matrix[pivot][k])) pivot = i
        }
        const row = matrix[pivot]
        if (Math.abs(row[k]) < 1e-10) throw new Error('Вырожденная геометрия рычагов подвески')
        matrix[pivot] = matrix[k]
        matrix[k] = row
        const value = rhs[pivot]
        rhs[pivot] = rhs[k]
        rhs[k] = value
        for (let i = k + 1; i < 5; i++) {
            const factor = matrix[i][k] / row[k]
            for (let j = k + 1; j < 5; j++) matrix[i][j] -= factor * row[j]
            rhs[i] -= factor * value
        }
    }
    for (let i = 4; i >= 0; i--) {
        for (let j = i + 1; j < 5; j++) rhs[i] -= matrix[i][j] * rhs[j]
        rhs[i] /= matrix[i][i]
    }
}

function solvePose(geometry: Geometry, travel: number, rack: number, table?: Kinematics) {
    const pose = [0, 0, 0, 0, 0]
    const step = 1e-6
    for (let iteration = 0; iteration < 16; iteration++) {
        const errors = residuals(geometry, travel, rack, pose)
        const residual = Math.max(...errors.map(Math.abs))
        if (residual < 1e-10) {
            if (table) table.maxResidual = Math.max(table.maxResidual, residual)
            return pose
        }
        const jacobian = errors.map(() => new Array<number>(5))
        for (let i = 0; i < 5; i++) {
            const previous = pose[i]
            pose[i] += step
            const next = residuals(geometry, travel, rack, pose)
            pose[i] = previous
            for (let j = 0; j < 5; j++) jacobian[j][i] = (next[j] - errors[j]) / step
        }
        solveCorrection(jacobian, errors)
        for (let i = 0; i < 5; i++) pose[i] -= errors[i]
    }
    throw new Error(`Не сходится геометрия подвески при ходе ${travel} м и смещении рейки ${rack} м`)
}

function upperConstraint(linkage: Linkage): Geometry['upper'] {
    if ('strutCar' in linkage) {
        const { strutCar: top, strutTyre: base } = linkage
        const height = top[1] - base[1]
        if (!(height > 0)) throw new Error('Нулевая или отрицательная высота стойки STRUT')
        return { top, base, slopeX: (top[0] - base[0]) / height, slopeZ: (top[2] - base[2]) / height }
    }
    return {
        front: rod(linkage.upperFront, linkage.upperJoint),
        rear: rod(linkage.upperRear, linkage.upperJoint)
    }
}

function prepareGeometry(linkage: Linkage) {
    const { lowerJoint, tieRod, rack } = linkage
    const upperJoint = 'strutCar' in linkage ? linkage.strutCar : linkage.upperJoint
    const fraction = (tieRod[1] - lowerJoint[1]) / (upperJoint[1] - lowerJoint[1])
    const arm = tieRod[2] - lowerJoint[2] - fraction * (upperJoint[2] - lowerJoint[2])
    if (!Number.isFinite(arm) || Math.abs(arm) < 1e-5) throw new Error('Нет плеча рулевой тяги подвески')
    const sign = Math.sign(arm)
    const steering = rod(rack, tieRod)
    steering.fixed = [rack[0] - linkage.toeOut, rack[1], rack[2]]
    const geometry: Geometry = {
        lowerFront: rod(linkage.lowerFront, lowerJoint),
        lowerRear: rod(linkage.lowerRear, lowerJoint),
        steering,
        upper: upperConstraint(linkage)
    }
    return { geometry, sign }
}

export function prepareStrutLength(linkage: Linkage) {
    const { geometry } = prepareGeometry(linkage)
    const { upper } = geometry
    if (!('top' in upper)) throw new Error('Ожидается подвеска STRUT')

    return (travel: number) => {
        const pose = solvePose(geometry, travel, 0)
        const [x, y, z] = strutTopInUpright(upper.top, travel, pose)
        const { base } = upper
        return Math.hypot(x - base[0], y - base[1], z - base[2])
    }
}

function wheelAngles(yaw: number, roll: number, pitch: number, staticCamber: number) {
    const inward = Math.cos(staticCamber)
    const up = Math.sin(staticCamber) * Math.cos(pitch)
    const forward = -Math.sin(staticCamber) * Math.sin(pitch)
    const x = Math.cos(roll) * inward + Math.sin(roll) * up
    const y = Math.cos(roll) * up - Math.sin(roll) * inward
    return {
        steer: yaw + Math.atan2(forward, x),
        camber: Math.atan2(-y, Math.hypot(x, forward))
    }
}

export function prepareKinematics(linkage: Linkage,
    bump: number,
    droop: number,
    centerAngle: number): Kinematics {

    const { geometry, sign } = prepareGeometry(linkage)
    const rackLimit = -sign * Math.abs(linkage.rackTravelPerDegree) * centerAngle
    const pose = createHubPose()
    const maxSteps = 512
    let steps = 16
    let steeringSteps = rackLimit ? steps : 0
    const exceedsTolerance = (position: number, angle: number) => position > .00005 || angle > .025 * Math.PI / 180
    while (steps <= maxSteps && steeringSteps <= maxSteps) {
        let refineTravel = false
        let refineSteering = false
        const table: Kinematics = {
            travelSteps: steps, steeringSteps, samples: [],
            maxResidual: 0, maxPositionError: 0, maxAngleError: 0
        }
        const [x0, z0] = solvePose(geometry, 0, 0, table)
        for (const spacing of [2, 1]) {
            for (let i = 0; i <= 2 * steps; i += spacing) {
                const travel = (i / steps - 1) * (i < steps ? droop : bump)
                for (let j = 0; j <= 2 * steeringSteps; j += spacing) {
                    if (spacing === 1 && i % 2 === 0 && j % 2 === 0) continue

                    const command = steeringSteps ? j / steeringSteps - 1 : 0
                    const [hubX, hubZ, yaw, roll, pitch] = solvePose(geometry, travel, command * rackLimit, table)
                    const x = hubX - x0
                    const z = hubZ - z0
                    const { steer, camber } = wheelAngles(yaw, roll, pitch, linkage.staticCamber)
                    if (Math.abs(steer) >= Math.PI / 2 || Math.abs(camber) >= Math.PI / 2) {
                        throw new Error('Недопустимый поворот ступицы подвески')
                    }
                    if (spacing === 2) {
                        table.samples.push(x, z, steer, camber)
                        continue
                    }
                    sampleHub(pose, table, bump, droop, travel, command, false)
                    if (steeringSteps && pose.steeringGain <= 0) throw new Error('Рулевая тяга подвески проходит мёртвую точку')
                    const positionError = Math.hypot(pose.offsetX - x, pose.offsetZ - z)
                    const angleError = Math.max(Math.abs(pose.steer - steer), Math.abs(pose.camber - camber))
                    table.maxPositionError = Math.max(table.maxPositionError, positionError)
                    table.maxAngleError = Math.max(table.maxAngleError, angleError)
                    if (exceedsTolerance(positionError, angleError)) {
                        if (j % 2 === 0) refineTravel = true
                        if (i % 2 === 0) refineSteering = true
                    }
                }
            }
        }
        if (!exceedsTolerance(table.maxPositionError, table.maxAngleError)) return table
        const refineBoth = steps < 64 || (!refineTravel && !refineSteering)
        if (refineTravel || refineBoth) steps *= 2
        if (refineSteering || refineBoth) steeringSteps *= 2
    }
    throw new Error('Погрешность интерполяции подвески выше 0,05 мм или 0,025° при пределе сетки ' + maxSteps)
}
