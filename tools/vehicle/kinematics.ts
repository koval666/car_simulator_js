import type { Kinematics, Linkage, Point } from '../../src/vehicle/profile.ts'
import { sampleHub, createHubPose } from '../../src/vehicle/kinematics.ts'

type Rod = { fixed: Point, upright: Point, length: number }

function rod(fixed: Point, upright: Point, correction = 0): Rod {
    const length = Math.hypot(fixed[0] - upright[0], fixed[1] - upright[1], fixed[2] - upright[2]) + correction
    if (!(length > 0)) throw new Error('Нулевая или отрицательная длина тяги DWB')
    return { fixed, upright, length }
}

function residuals(rods: Rod[], travel: number, rack: number, pose: number[]) {
    const [x, z, steer, camber, pitch] = pose
    const s = Math.sin(steer), c = Math.cos(steer)
    const sc = Math.sin(camber), cc = Math.cos(camber)
    const sp = Math.sin(pitch), cp = Math.cos(pitch)
    return rods.map(({ fixed, upright, length }, index) => {
        const [rx, ry, rz] = upright
        const y = ry * cp + rz * sp
        const back = ry * sp - rz * cp
        const right = cc * rx + sc * y
        const dx = x + c * right + s * back - fixed[0] - (index === 4 ? rack : 0)
        const dy = travel + cc * y - sc * rx - fixed[1]
        const dz = z + c * back - s * right + fixed[2]
        return Math.hypot(dx, dy, dz) - length
    })
}

function solveCorrection(matrix: number[][], rhs: number[]) {
    for (let k = 0; k < 5; k++) {
        let pivot = k
        for (let i = k + 1; i < 5; i++) {
            if (Math.abs(matrix[i][k]) > Math.abs(matrix[pivot][k])) pivot = i
        }
        const row = matrix[pivot]
        if (Math.abs(row[k]) < 1e-10) throw new Error('Вырожденная геометрия рычагов DWB')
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

function solvePose(rods: Rod[], travel: number, rack: number, table: Kinematics) {
    const pose = [0, 0, 0, 0, 0]
    const step = 1e-6
    for (let iteration = 0; iteration < 16; iteration++) {
        const errors = residuals(rods, travel, rack, pose)
        const residual = Math.max(...errors.map(Math.abs))
        if (residual < 1e-10) {
            table.maxResidual = Math.max(table.maxResidual, residual)
            return pose
        }
        const jacobian = errors.map(() => new Array<number>(5))
        for (let i = 0; i < 5; i++) {
            const previous = pose[i]
            pose[i] += step
            const next = residuals(rods, travel, rack, pose)
            pose[i] = previous
            for (let j = 0; j < 5; j++) jacobian[j][i] = (next[j] - errors[j]) / step
        }
        solveCorrection(jacobian, errors)
        for (let i = 0; i < 5; i++) pose[i] -= errors[i]
    }
    throw new Error(`Не сходится геометрия DWB при ходе ${travel} м и смещении рейки ${rack} м`)
}

export function prepareKinematics(linkage: Linkage,
    bump: number,
    droop: number,
    centerAngle: number): Kinematics {

    const { upperJoint, lowerJoint, tieRod, rack, rackTravelPerDegree } = linkage
    const fraction = (tieRod[1] - lowerJoint[1]) / (upperJoint[1] - lowerJoint[1])
    const arm = tieRod[2] - lowerJoint[2] - fraction * (upperJoint[2] - lowerJoint[2])
    if (!Number.isFinite(arm) || Math.abs(arm) < 1e-5) throw new Error('Нет плеча рулевой тяги DWB')
    const sign = Math.sign(arm)
    const rackLimit = -sign * Math.abs(rackTravelPerDegree) * centerAngle
    const rods = [
        rod(linkage.upperFront, upperJoint), rod(linkage.upperRear, upperJoint),
        rod(linkage.lowerFront, lowerJoint), rod(linkage.lowerRear, lowerJoint),
        rod(rack, tieRod, sign * linkage.toeOut)
    ]
    const pose = createHubPose()
    for (let steps = 16; steps <= 64; steps *= 2) {
        const steeringSteps = rackLimit ? steps : 0
        const table: Kinematics = {
            travelSteps: steps, steeringSteps, samples: [],
            maxResidual: 0, maxPositionError: 0, maxAngleError: 0
        }
        const [x0, z0] = solvePose(rods, 0, 0, table)
        for (const spacing of [2, 1]) {
            for (let i = 0; i <= 2 * steps; i += spacing) {
                const travel = (i / steps - 1) * (i < steps ? droop : bump)
                for (let j = 0; j <= 2 * steeringSteps; j += spacing) {
                    if (spacing === 1 && i % 2 === 0 && j % 2 === 0) continue

                    const command = steeringSteps ? j / steeringSteps - 1 : 0
                    const [hubX, hubZ, steer, roll] = solvePose(rods, travel, command * rackLimit, table)
                    const x = hubX - x0
                    const z = hubZ - z0
                    const camber = roll - linkage.staticCamber
                    if (Math.abs(steer) >= Math.PI / 2 || Math.abs(camber) >= Math.PI / 2) {
                        throw new Error('Недопустимый поворот ступицы DWB')
                    }
                    if (spacing === 2) {
                        table.samples.push(x, z, steer, camber)
                        continue
                    }
                    sampleHub(pose, table, bump, droop, travel, command, false)
                    if (steeringSteps && pose.steeringGain <= 0) throw new Error('Рулевая тяга DWB проходит мёртвую точку')
                    table.maxPositionError = Math.max(table.maxPositionError, Math.hypot(pose.offsetX - x, pose.offsetZ - z))
                    table.maxAngleError = Math.max(table.maxAngleError, Math.abs(pose.steer - steer), Math.abs(pose.camber - camber))
                }
            }
        }
        if (table.maxPositionError <= .00005 && table.maxAngleError <= .025 * Math.PI / 180) return table
    }
    throw new Error('Погрешность интерполяции DWB выше 0,05 мм или 0,025° на сетке 64 × 64')
}
