function replaceOnce(source, original, replacement) {
    const start = source.indexOf(original)
    if (start < 0 || start !== source.lastIndexOf(original)) {
        throw new Error(`Не найдено однозначное место замены в модели контакта: ${original}`)
    }
    return source.replace(original, replacement)
}

function reduceSupports(source, indices) {
    source = replaceOnce(source, 'Array.from({ length: 9 }, (_, i) => sample(i))',
        `${JSON.stringify(indices)}.map(sample)`)
    source = replaceOnce(source, 'weight: (row === 0 ? .5 : .25) * (column === 0 ? .5 : .25)',
        indices.length === 1 ? 'weight: 1' : 'weight: row === 0 ? .5 : .125')
    if (indices.length > 1) return source

    const reaction = `const damping = coupe.tireDamping * Math.min(1, part.deflection / .003)
            part.load = part.weight * Math.max(0, coupe.tireRate * part.deflection + damping * rate)`
    source = replaceOnce(source.replaceAll('\r\n', '\n'), reaction,
        'part.load = .5 * (normalLoad(part.deflection, rate) + normalLoad(part.deflection - shoulderGap, rate))')
    return source + `
function normalLoad(deflection: number, rate: number) {
    if (deflection <= 0) return 0
    const damping = coupe.tireDamping * Math.min(1, deflection / .003)
    return Math.max(0, coupe.tireRate * deflection + damping * rate)
}
`
}

export function contactSupports(variant) {
    if (variant === 'A' || variant === 'B') return null
    if (variant !== 'C' && variant !== 'D') throw new Error(`Неизвестный вариант опор: ${variant}`)

    const indices = variant === 'C' ? [0, 2, 4, 6, 8] : [4]
    let patchChanged = false
    let wheelChanged = false
    return {
        name: 'contact-supports',
        enforce: 'pre',
        transform(source, id) {
            if (id.endsWith('/src/physics/tires/patch.ts')) {
                const patch = reduceSupports(source, indices)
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
                throw new Error(`Не удалось переключить геометрию пятна контакта для варианта ${variant}`)
            }
        }
    }
}
