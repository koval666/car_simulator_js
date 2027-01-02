import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

function lines(text) {
    return text.split(/\r?\n/).map(line => line.replace(/[;#].*$/, '').trim())
}

function numeric(value, source) {
    const number = Number(value)
    if (!value?.trim() || !Number.isFinite(number)) throw new Error('Ожидается число в ' + source)
    return number
}

function parseCurve(rows, separator, source, allowConstant) {
    const curve = []
    for (const [i, row] of rows.entries()) {
        if (!row) continue
        const location = source + ', строка ' + (i + 1)
        const pair = row.split(separator)
        if (pair.length !== 2) throw new Error('Ожидается пара чисел в ' + location)
        const [x, y] = pair.map(value => numeric(value, location))
        if (x === curve.at(-1)?.[0] && y === curve.at(-1)[1]) continue
        if (curve.length && x <= curve.at(-1)[0]) throw new Error('Нарушен порядок аргументов в ' + location)
        curve.push([x, y])
    }
    if (allowConstant && curve.length === 1) curve.push([curve[0][0] + 1, curve[0][1]])
    if (curve.length < 2) throw new Error('Нужно не менее двух точек в ' + source)
    return curve
}

function readLut(file, read, source, allowConstant) {
    if (!/\.lut$/i.test(file)) throw new Error('Ожидается имя LUT в ' + source)
    return parseCurve(lines(read(file)), '|', file, allowConstant)
}

class Section {
    fields = new Map()

    constructor(source, read) {
        this.source = source
        this.read = read
    }

    text(key, fallback) {
        const value = this.fields.get(key)
        if (value) return value
        if (fallback !== undefined) return fallback
        throw new Error('Нет значения ' + this.source + '.' + key)
    }

    number(key, fallback) {
        return numeric(this.text(key, fallback?.toString()), this.source + '.' + key)
    }

    flag(key) {
        const value = this.number(key)
        if (value !== 0 && value !== 1) throw new Error('Ожидается 0 или 1 в ' + this.source + '.' + key)
        return value === 1
    }

    filterTime(key) {
        const filter = this.number(key)
        if (filter < 0 || filter >= 1) throw new Error('Неверный коэффициент ' + this.source + '.' + key)
        return filter === 0 ? 0 : -1 / (333 * Math.log(filter))
    }

    point(key) {
        const source = this.source + '.' + key
        const values = this.text(key).split(',')
        if (values.length !== 3) throw new Error('Ожидаются три координаты в ' + source)
        return values.map(value => numeric(value, source))
    }

    curve(key, { allowConstant } = {}) {
        const value = this.text(key)
        const source = this.source + '.' + key
        if (value.startsWith('(') && value.endsWith(')')) {
            return parseCurve(value.slice(1, -1).split('|'), '=', source, allowConstant)
        }
        return readLut(value, this.read, source, allowConstant)
    }
}

export function parseIni(file, read, { includeSections, separator } = {}) {
    const sections = new Map()
    let current
    for (const [i, line] of lines(read(file)).entries()) {
        if (!line || separator?.test(line)) continue
        const header = line.match(/^\[([^\]]+)]$/)
        if (header) {
            const name = header[1].trim().toUpperCase()
            if (includeSections && !includeSections.includes(name)) {
                current = undefined
                continue
            }
            if (sections.has(name)) throw new Error('Повтор секции ' + file + ' [' + name + ']')
            current = new Section(file + ' [' + name + ']', read)
            sections.set(name, current)
            continue
        }
        if (includeSections && !current) continue
        const split = line.indexOf('=')
        if (!current || split <= 0) throw new Error('Ошибка в ' + file + ', строка ' + (i + 1))
        const key = line.slice(0, split).trim().toUpperCase()
        if (current.fields.has(key)) throw new Error('Повтор поля ' + current.source + '.' + key)
        current.fields.set(key, line.slice(split + 1).trim())
    }
    return {
        section(name) {
            if (!sections.has(name)) throw new Error('Нет секции ' + file + ' [' + name + ']')
            return sections.get(name)
        },
        optional: name => sections.get(name),
        numbered(prefix) {
            const group = [...sections.keys()].filter(name => name.startsWith(prefix + '_')
                && /^\d+$/.test(name.slice(prefix.length + 1)))
            return group.map((_, i) => this.section(prefix + '_' + i))
        }
    }
}

export function openData(directory) {
    const names = new Map()
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (!entry.isFile() || !/\.(ini|lut|rto)$/i.test(entry.name)) continue
        const key = entry.name.toLowerCase()
        if (names.has(key)) throw new Error('Неоднозначное имя файла ' + entry.name)
        names.set(key, entry.name)
    }

    const files = new Map()
    function read(file) {
        const name = names.get(file.toLowerCase())
        if (!name) throw new Error('Нет открытого файла ' + file + ' в каталоге данных')
        if (!files.has(name)) files.set(name, readFileSync(join(directory, name), 'utf8'))
        return files.get(name)
    }

    function ratios(file) {
        if (!/\.rto$/i.test(file)) throw new Error('Ожидается таблица передач RTO')
        return lines(read(file)).filter(Boolean).map(row => {
            const fields = row.split('|')
            if (fields.length !== 2) throw new Error('Некорректная строка в ' + file)
            return { label: fields[0].trim().replace('//', '/'), value: fields[1] }
        })
    }

    return {
        ratioAt(file, index) {
            const row = ratios(file)[index]
            const ratio = row && numeric(row.value, file)
            if (!(ratio > 0)) throw new Error('Нет допустимой передачи ' + index + ' в ' + file)
            return { label: row.label, ratio, source: file, index }
        },
        ratio(file, pair) {
            const matches = ratios(file).filter(row => row.label === pair)
            if (matches.length > 1) throw new Error('Повтор главной пары ' + pair + ' в ' + file)
            const ratio = matches.length && numeric(matches[0].value, file)
            if (!(ratio > 0)) throw new Error('Нет допустимой главной пары ' + pair + ' в ' + file)
            return ratio
        },
        lut: name => readLut(name, read, name),
        ini: (name, options) => parseIni(name, read, options),
        optional: (name, options) => names.has(name) ? parseIni(name, read, options) : undefined,
        files
    }
}
