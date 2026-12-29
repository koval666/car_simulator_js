import { Vector3 } from 'three'
import { wheelAxles, sprungInertia, sprungInertiaYZ, sprungMass } from '../vehicle/coupe'

// В горячем цикле решателя развёрнутые операции быстрее. При смене размерности нужно обновить все три операции ниже.
const size = 10

export function dot(a: Float64Array, b: Float64Array) {
    let sum = 0
    sum += a[0] * b[0]
    sum += a[1] * b[1]
    sum += a[2] * b[2]
    sum += a[3] * b[3]
    sum += a[4] * b[4]
    sum += a[5] * b[5]
    sum += a[6] * b[6]
    sum += a[7] * b[7]
    sum += a[8] * b[8]
    sum += a[9] * b[9]
    return sum
}

export function addScaled(out: Float64Array, row: Float64Array, scale: number) {
    out[0] += row[0] * scale
    out[1] += row[1] * scale
    out[2] += row[2] * scale
    out[3] += row[3] * scale
    out[4] += row[4] * scale
    out[5] += row[5] * scale
    out[6] += row[6] * scale
    out[7] += row[7] * scale
    out[8] += row[8] * scale
    out[9] += row[9] * scale
}

export function applyContact(v: Float64Array,
    forward: Constraint,
    left: Constraint,
    twist: Constraint,
    jx: number,
    jy: number,
    moment: number) {

    const x = forward.response
    const y = left.response
    const z = twist.response
    const dx = jx - forward.impulse
    const dy = jy - left.impulse
    const dz = moment - twist.impulse

    v[0] = v[0] + x[0] * dx + y[0] * dy + z[0] * dz
    v[1] = v[1] + x[1] * dx + y[1] * dy + z[1] * dz
    v[2] = v[2] + x[2] * dx + y[2] * dy + z[2] * dz
    v[3] = v[3] + x[3] * dx + y[3] * dy + z[3] * dz
    v[4] = v[4] + x[4] * dx + y[4] * dy + z[4] * dz
    v[5] = v[5] + x[5] * dx + y[5] * dy + z[5] * dz
    v[6] = v[6] + x[6] * dx + y[6] * dy + z[6] * dz
    v[7] = v[7] + x[7] * dx + y[7] * dy + z[7] * dz
    v[8] = v[8] + x[8] * dx + y[8] * dy + z[8] * dz
    v[9] = v[9] + x[9] * dx + y[9] * dy + z[9] * dz

    forward.impulse = jx
    left.impulse = jy
    twist.impulse = moment
}

export class Constraint {
    readonly row = new Float64Array(size)
    readonly response = new Float64Array(size)
    inverseMass = 0
    impulse = 0

    setPoint(r: Vector3, axis: Vector3, wheel?: number, travelAxis?: Vector3) {
        this.row[0] = axis.x
        this.row[1] = axis.y
        this.row[2] = axis.z
        this.row[3] = r.y * axis.z - r.z * axis.y
        this.row[4] = r.z * axis.x - r.x * axis.z
        this.row[5] = r.x * axis.y - r.y * axis.x
        if (wheel !== undefined) this.row[6 + wheel] = travelAxis ? axis.dot(travelAxis) : axis.y
    }

    prepare(matrix: Inertia) {
        this.impulse = 0
        matrix.solve(this.row, this.response)
        this.inverseMass = dot(this.row, this.response)
    }

    apply(velocity: Float64Array, impulse: number) {
        addScaled(velocity, this.response, impulse - this.impulse)
        this.impulse = impulse
    }
}

export class Inertia {
    private readonly lower = new Float64Array(size * size)
    private readonly row = new Constraint()
    private readonly axes = [new Vector3(1,0,0), new Vector3(0,1,0), new Vector3(0,0,1)]

    reset() {
        this.lower.fill(0)
        for (let i = 0; i < 3; ++i) {
            this.lower[i * (size + 1)] = sprungMass
            this.lower[(i + 3) * (size + 1)] = sprungInertia[i]
        }
        this.lower[5 * size + 4] = sprungInertiaYZ
    }

    addWheel(index: number,
        arm: Vector3,
        travelAxis: Vector3,
        acceleration: Vector3,
        force: Float64Array) {
        const { wheelMass } = wheelAxles[index]
        const jacobian = this.row.row
        jacobian.fill(0)
        for (const axis of this.axes) {
            this.row.setPoint(arm, axis, index, travelAxis)
            addScaled(force, jacobian, -wheelMass * acceleration.dot(axis))
            for (let i = 0; i < size; i++) {
                if (jacobian[i] === 0) continue
                for (let j = 0; j <= i; j++) {
                    this.lower[i * size + j] += wheelMass * jacobian[i] * jacobian[j]
                }
            }
        }
    }

    factor() {
        const l = this.lower
        for (let i = 0; i < size; i++) {
            for (let j = 0; j <= i; j++) {
                let value = l[i * size + j]
                for (let k = 0; k < j; ++k) value -= l[i * size + k] * l[j * size + k]
                l[i * size + j] = i === j ? Math.sqrt(value) : value / l[j * size + j]
            }
        }
    }

    solve(rhs: Float64Array, result: Float64Array) {
        const l = this.lower
        for (let i = 0; i < size; i++) {
            let v = rhs[i]
            for (let j = 0; j < i; ++j) v -= l[i * size + j] * result[j]
            result[i] = v / l[i * size + i]
        }
        for (let i = size - 1; i >= 0; i--) {
            let v = result[i]
            for (let j = i + 1; j < size; ++j) v -= l[j * size + i] * result[j]
            result[i] = v / l[i * size + i]
        }
    }
}
