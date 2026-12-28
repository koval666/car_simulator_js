function replaceOnce(source, original, replacement) {
    const start = source.indexOf(original)
    if (start < 0 || start !== source.lastIndexOf(original)) {
        throw new Error(`Не найдено однозначное место замены в модели контакта: ${original}`)
    }
    return source.replace(original, replacement)
}

function reduceSupports(source, indices, layout) {
    source = replaceOnce(source, 'Array.from({ length: 9 }, (_, i) => sample(i, axle))',
        `${JSON.stringify(indices)}.map(i => sample(i, axle))`)
    const weight = 'weight: (row === 0 ? .5 : .25) * (column === 0 ? .5 : .25)'
    if (layout === 'corners') {
        return replaceOnce(source, weight, 'weight: row === 0 ? .5 : .125')
    }
    if (layout === 'staticCross') {
        source = replaceOnce(source, 'const row = Math.floor(index / 3) - 1', `const row = Math.floor(index / 3) - 1
    const compression = axle.tire.radius - axle.hubHeight - axle.shoulderGap / 2
    const sideWeight = .25 * compression / (compression + axle.shoulderGap / 2)`)
        return replaceOnce(source, weight, 'weight: row !== 0 ? .25 : column !== 0 ? sideWeight : .5 - 2 * sideWeight')
    }

    const reaction = `const damping = this.axle.tire.damping * Math.min(1, part.deflection / .003)
            part.load = part.weight * Math.max(0, tireRate * part.deflection + damping * rate)`
    const limitCenter = layout === 'limitedCross'
    const load = layout === 'loadCross' || limitCenter
        ? `const local = normalLoad(part.deflection, rate)
            if (part.longitudinal !== 0) {
                part.load = .25 * local${limitCenter ? '\n                endLoad += .5 * local' : ''}
            } else {
                const shoulder = normalLoad(part.deflection - shoulderGap, rate)
                part.load = part.lateral !== 0 ? .125 * (local + shoulder) : .25 * Math.max(0, local - ${limitCenter ? 'Math.min(shoulder, endLoad)' : 'shoulder'})
            }`
        : 'part.load = .5 * (normalLoad(part.deflection, rate) + normalLoad(part.deflection - shoulderGap, rate))'
    if (limitCenter) {
        source = replaceOnce(source, 'readonly pressureCenter = new Vector3()', `private readonly loadOrder
    readonly pressureCenter = new Vector3()`)
        source = replaceOnce(source, '.map(i => sample(i, axle))', `.map(i => sample(i, axle))
        this.loadOrder = [this.samples[0], this.samples[4], this.samples[1], this.samples[2], this.samples[3]]`)
        source = replaceOnce(source, 'const angular = this.pointVelocity.fromArray(velocity, 3)', `const angular = this.pointVelocity.fromArray(velocity, 3)
        let endLoad = 0`)
        source = replaceOnce(source.replaceAll('\r\n', '\n'), 'for (const part of this.samples) {\n            part.load = 0',
            'for (const part of this.loadOrder) {\n            part.load = 0')
    }
    source = replaceOnce(source, weight + ',', '')
    source = replaceOnce(source.replaceAll('\r\n', '\n'), reaction, load.replaceAll('normalLoad(', 'normalLoad(this.axle, tireRate, ')
        .replaceAll('shoulderGap', 'this.axle.shoulderGap'))
    return source + `
function normalLoad(axle: Axle, tireRate: number, deflection: number, rate: number) {
    if (deflection <= 0) return 0
    const damping = axle.tire.damping * Math.min(1, deflection / .003)
    return Math.max(0, tireRate * deflection + damping * rate)
}
`
}

export function contactSupports(count, layout = count === 1 ? 'center' : 'corners') {
    if (count === 9) return null
    if (count !== 5 && count !== 1) throw new Error(`Неизвестное число опор: ${count}`)

    const cross = layout === 'staticCross' || layout === 'loadCross' || layout === 'limitedCross'
    if (count === 1 ? layout !== 'center' : !cross && layout !== 'corners') {
        throw new Error(`Неизвестная схема для ${count} опор: ${layout}`)
    }
    const indices = count === 1 ? [4] : cross ? [1, 3, 4, 5, 7] : [0, 2, 4, 6, 8]
    let patchChanged = false
    let wheelChanged = false
    return {
        name: 'contact-supports',
        enforce: 'pre',
        transform(source, id) {
            if (id.endsWith('/src/physics/tires/patch.ts')) {
                const patch = reduceSupports(source, indices, layout)
                patchChanged = true
                return patch
            }
            if (id.endsWith('/src/physics/contact.ts')) {
                const wheel = replaceOnce(source, 'this.patch.samples[4].deflection',
                    `this.patch.samples[${indices.indexOf(4)}].deflection`)
                wheelChanged = true
                return wheel
            }
        },
        buildEnd(error) {
            if (!error && (!patchChanged || !wheelChanged)) {
                throw new Error(`Не удалось переключить геометрию пятна контакта для ${count} опор`)
            }
        }
    }
}
