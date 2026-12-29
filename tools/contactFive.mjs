function replaceOnce(source, original, replacement) {
    const start = source.indexOf(original)
    if (start < 0 || start !== source.lastIndexOf(original)) {
        throw new Error(`Не найдено однозначное место замены для пяти сил: ${original}`)
    }
    return source.replace(original, replacement)
}

const column = `
class TreadColumn {
    private readonly center: ContactPatch['samples'][number]
    readonly solver: Traction
    private readonly parts: Traction[]
    private readonly samples: ContactPatch['samples']
    private inverseCapacity = 0

    constructor(wheel: Wheel, side: number) {
        const indices = [side, side + 3, side + 6]
        this.samples = indices.map(i => wheel.patch.samples[i])
        this.parts = indices.map(i => wheel.traction[i])
        for (const part of this.parts) part.inColumn = true
        this.center = {
            ...this.samples[1],
            offset: new Vector3(),
            arm: new Vector3(),
            ray: new AsphaltRay()
        }
        this.solver = new Traction(this.center)
    }

    locate(grip: number) {
        const { center, parts, samples } = this
        center.load = 0
        center.arm.set(0, 0, 0)
        center.offset.set(0, 0, 0)
        let capacity = 0
        for (let i = 0; i < parts.length; i++) {
            const part = parts[i]
            center.load += part.appliedLoad
            if (!part.capacity) continue
            capacity += part.capacity
            center.arm.addScaledVector(samples[i].arm, part.capacity)
            center.offset.addScaledVector(samples[i].offset, part.capacity)
        }
        this.inverseCapacity = capacity ? 1 / capacity : 0
        if (!capacity) {
            this.solver.reset()
            return false
        }
        center.arm.multiplyScalar(this.inverseCapacity)
        center.offset.multiplyScalar(this.inverseCapacity)
        center.ray.friction = capacity / (grip * center.load)
        return true
    }

    distribute() {
        const x = this.solver.impulseX * this.inverseCapacity
        const y = this.solver.impulseY * this.inverseCapacity
        for (const part of this.parts) {
            part.impulseX = x * part.capacity
            part.impulseY = y * part.capacity
        }
    }
}
`

function groupWheel(source) {
    source = replaceOnce(source, "import { ContactPatch }", "import { AsphaltRay, ContactPatch }")
    source = replaceOnce(source, 'readonly traction: Traction[]', `readonly traction: Traction[]
    readonly solvers: Traction[]
    private readonly columns: TreadColumn[]`)
    source = replaceOnce(source, 'this.index = index', `this.columns = [new TreadColumn(this, 0), new TreadColumn(this, 2)]
        this.solvers = [this.traction[1], this.columns[0].solver, this.traction[4], this.columns[1].solver, this.traction[7]]
        this.index = index`)
    source = replaceOnce(source, 'for (const part of this.traction) part.reset()', `for (const part of this.traction) part.reset()
            for (const column of this.columns) column.solver.reset()`)
    const activate = `if (part.capacity) {
                part.prepareSolver(this.longitudinalInverseMass, this.left.inverseMass)
                this.activeTraction[this.activeCount++] = part
            }`
    source = replaceOnce(source, activate, '')
    source = replaceOnce(source, 'const rolling = Math.tanh(rim / .15)', `for (const column of this.columns) {
            if (!column.locate(this.tire.grip)) continue
            column.solver.prepare(this.patch, this.tire, this.forwardAxis, this.leftAxis, vx, vy, yaw,
                this.steeringRate, this.camber, rim, dt, previousX, previousY)
        }

        for (const part of this.solvers) {
            ${activate}
        }

        const rolling = Math.tanh(rim / .15)`)
    source = replaceOnce(source, 'if (this.patch.gravelLoad < this.load) {', `if (this.patch.gravelLoad < this.load) {
            for (const column of this.columns) column.distribute()`)
    source = replaceOnce(source, 'if (this.appliedLoad) {', `if (this.appliedLoad) {
            for (const column of this.columns) column.distribute()`)
    return source + column
}

function prepareLocalContact(source) {
    source = replaceOnce(source, 'private readonly sample: Sample', `inColumn = false
    private readonly sample: Sample`)
    const scales = 'this.slipAngleScale = this.rollingAngleScale * transport / angleSpeed'
    return replaceOnce(source, scales, scales + '\n        if (this.inColumn) return')
}

export function contactFive() {
    let wheelChanged = false
    let tractionChanged = false
    return {
        name: 'contact-five',
        enforce: 'pre',
        transform(source, id) {
            const path = id.split('?')[0]
            if (path.endsWith('/src/physics/contact.ts')) {
                const wheel = groupWheel(source.replaceAll('\r\n', '\n'))
                wheelChanged = true
                return wheel
            }
            if (path.endsWith('/src/physics/tires/traction.ts')) {
                const traction = prepareLocalContact(source)
                tractionChanged = true
                return traction
            }
        },
        buildEnd(error) {
            if (!error && (!wheelChanged || !tractionChanged)) {
                throw new Error('Не удалось включить пять расчётов сил для девяти опор')
            }
        }
    }
}
