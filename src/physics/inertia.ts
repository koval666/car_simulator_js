import { Vector3 } from 'three'
import { wheelAxles, sprungInertia, sprungInertiaYZ, sprungMass } from '../vehicle/coupe'

const size = 10
export function dot(a: Float64Array, b: Float64Array) {
    let sum = 0
    for (let i = 0; i < size; ++i) sum += a[i] * b[i]
    return sum
}

export function addScaled(out: Float64Array, row: Float64Array, scale: number) {
    for (let i = 0; i < size; ++i) out[i] += row[i] * scale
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
