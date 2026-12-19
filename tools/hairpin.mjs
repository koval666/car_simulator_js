import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const sections = [
    {name: 'Подход', x: -195, z: -92.5, axis: 2, span: 10},
    {name: 'Шпилька', x: -267, z: -76, axis: 0, span: 10},
    {name: 'Поребрик', x: -260.5, z: -76, axis: 0, span: .8},
    {name: 'Выход', x: -218, z: -46, axis: 2, span: 10}
]

const fills = {ROAD: '#696f77', GRASS: '#9bb384', GRAVEL: '#d4b986', KERB: '#c63732'}

function slice(surface, axis, plane) {
    const fixed = 2 - axis
    const segments = []
    for (let i = 0; i < surface.length; i += 10) {
        const cuts = []
        for (let v = 0; v < 3; v++) {
            const a = i + 3 * v
            const b = i + 3 * ((v + 1) % 3)
            if ((surface[a + fixed] < plane) === (surface[b + fixed] < plane)) continue
            const t = (plane - surface[a + fixed]) / (surface[b + fixed] - surface[a + fixed])
            const value = k => surface[a + k] + t * (surface[b + k] - surface[a + k])
            cuts.push({at: value(axis), y: value(1)})
        }
        if (cuts.length === 2) {
            const [a, b] = cuts.sort((a, b) => a.at - b.at)
            if (b.at - a.at > 1e-7) segments.push({a, b, index: surface[i + 9]})
        }
    }
    return segments
}

function height(segments, position) {
    let top
    for (const {a, b, index} of segments) {
        if (a.at > position || position > b.at) continue
        const y = a.y + (b.y - a.y) * (position - a.at) / (b.at - a.at)
        if (!top || top.y < y) top = {y, index}
    }
    return top
}

function profile(section, source, surface, materials) {
    const {x, z, span, axis} = section
    const plane = axis === 0 ? z : x
    const center = axis === 0 ? x : z
    const original = slice(source, axis, plane)
    const packed = slice(surface, axis, plane)
    const samples = []
    for (let i = -200; i <= 200; i++) {
        const offset = i * span / 200
        const position = center + offset
        const a = height(original, position)
        const b = height(packed, position)
        if (!a || !b || a.index !== b.index || Math.abs(a.y - b.y) > .0001) {
            throw new Error('Сечение «' + section.name + '» не совпало на отметке ' + position + ' м')
        }
        const key = materials[a.index].key
        samples.push({offset, x: axis === 0 ? position : x, z: axis === 2 ? position : z, sourceY: a.y, surfaceY: b.y, key})
    }
    return {...section, samples, plane}
}

function label(x, y, title, size = 14) {
    return '<text x="' + x + '" y="' + y + '" font-size="' + size + '">' + title + '</text>'
}

function map(surface, materials, points, profiles) {
    const x = v => ((v + 287) * 5.6).toFixed(2)
    const z = v => ((v + 123) * 5.6).toFixed(2)
    const paths = {}
    for (let i = 0; i < surface.length; i += 10) {
        const {key} = materials[surface[i + 9]]
        if (surface[i] < -310 || surface[i] > -153 || surface[i + 2] < -147 || surface[i + 2] > 5) continue
        const triangle = [i, i + 3, i + 6].map(j => x(surface[j]) + ',' + z(surface[j + 2]))
        paths[key] = (paths[key] || '') + 'M' + triangle.join('L') + 'Z'
    }
    const elements = ['<svg x="30" y="100" width="640" height="560" overflow="hidden">']
    for (const [key, path] of Object.entries(paths)) {
        const color = fills[key] ?? '#969ca2'
        elements.push('<path d="' + path + '" fill="' + color + '" stroke="' + color + '" stroke-width=".5"/>')
    }
    const route = points.filter(p => p.s > 530 && p.s < 760).map(p => x(p.x) + ',' + z(p.z))
    elements.push('<polyline points="' + route.join(' ') + '" fill="none" stroke="#ffdf4d" stroke-width="2" stroke-dasharray="6 4"/>')
    for (const profile of profiles) {
        if (profile.span < 1) continue
        const first = profile.samples[0], last = profile.samples.at(-1)
        elements.push('<path stroke="#fff" stroke-width="2" d="M' + x(first.x) + ',' + z(first.z) + ' L' + x(last.x) + ',' + z(last.z) + '"/>')
        elements.push(label(+x(last.x) - 25, +z(last.z) + 21, profile.name))
    }
    elements.push('<path d="M570 180h-50l10 -5m-10 5l10 5" stroke="#fff" stroke-width="3" fill="none"/>')
    elements.push('</svg>')
    return elements.join('')
}

function chart({name, axis, plane, samples}, index) {
    const heights = samples.map(p => p.surfaceY)
    const min = Math.min(...heights), max = Math.max(...heights)
    const pos = i => (i * 480 / (samples.length - 1)).toFixed(1)
    const y = h => (98 - 80 * (h - min) / (max - min)).toFixed(2)
    const coord = p => (axis === 0 ? 'X ' + p.x : 'Z ' + p.z) + ' м'
    const elements = ['<g transform="translate(750 ' + (110 + index * 149) + ')">']
    elements.push(label(0, 0, name + ' · ' + (axis === 0 ? 'Z ' : 'X ') + plane + ' м', 17))
    elements.push(label(-60, 22, max.toFixed(3)), label(-60, 102, min.toFixed(3)))
    elements.push('<rect y="18" width="480" height="80" fill="#edf0f3"/>')
    for (let i = 1; i < samples.length; i++) {
        const a = samples[i - 1], b = samples[i]
        elements.push('<path d="M' + pos(i - 1) + ',' + y(a.sourceY) + ' L' + pos(i) + ',' + y(b.sourceY) +
            '" stroke="' + fills[a.key] + '" stroke-width="4" stroke-linecap="round"/>')
        if (i % 12 === 0) elements.push('<circle cx="' + pos(i) + '" cy="' + y(b.surfaceY) + '" r="1.2"/>')
    }
    elements.push(label(0, 119, coord(samples[0])), label(395, 119, coord(samples.at(-1))), '</g>')
    return elements.join('')
}

export function measureHairpin(target, source, materials, points, name) {
    const data = readFileSync(join(target, 'surface.bin'))
    const surface = new Float32Array(data.buffer, data.byteOffset, data.length / 4)
    const profiles = sections.map(section => profile(section, source, surface, materials))
    const csv = ['section,offset,x,z,sourceY,surfaceY,key']
    let maxError = 0
    for (const {name, samples} of profiles) {
        for (const p of samples) {
            csv.push([name, p.offset, p.x, p.z, p.sourceY, p.surfaceY, p.key].join(','))
            maxError = Math.max(maxError, Math.abs(p.sourceY - p.surfaceY))
        }
    }
    const svg = [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1270 730" fill="#172336" font-family="Arial,sans-serif">',
        '<rect width="1270" height="730" fill="#fff"/>',
        label(30, 42, name + ' · первая шпилька', 26),
        label(30, 72, 'X вправо, Z вниз · жёлтым показана траектория ИИ, белым — линии сечений'),
        label(690, 72, 'Высота Y, м · линии по исходной сетке, точки по surface.bin'),
        map(surface, materials, points, profiles),
        ...profiles.map(chart),
        label(30, 692, 'Зелёный — трава, серый — дорога, красный — поребрик, песочный — гравий'),
        '</svg>'
    ]
    writeFileSync(join(target, 'hairpin.svg'), svg.join('\n'))
    writeFileSync(join(target, 'samples.csv'), csv.join('\n') + '\n')
    const {x, z, surfaceY: y} = profiles[0].samples[200]
    const start = {x, y, z, yaw: 1.46}
    return {start, samples: csv.length - 1, maxError}
}
