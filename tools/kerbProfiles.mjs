const distance = (a, b) => Math.hypot(a[0] - b[0], a[2] - b[2])
const interpolate = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t)
const round = value => Math.round(value * 1000) / 1000

function median(values) {
    if (!values.length) return null
    const sorted = values.slice().sort((a, b) => a - b)
    return round(sorted[Math.floor(sorted.length / 2)])
}

function outlineIndex(weld) {
    const buckets = new Map()
    const vertices = []
    function index(point) {
        // У соседних плит Сочи общий торец разбит по-разному. Объединяем близкие вершины
        // только для обхода контура. Высоты профилей снимаем с исходных треугольников.
        const key = (i, j) => [Math.floor(point[0] * 25) + i, Math.floor(point[2] * 25) + j].join()
        for (let i = -1; i <= 1; i++) {
            for (let j = -1; j <= 1; j++) {
                for (const id of buckets.get(key(i, j)) ?? []) {
                    const p = vertices[id]
                    if (weld ? distance(p, point) < .04 && Math.abs(p[1] - point[1]) < .03 : p.every((v, k) => point[k] === v)) return id
                }
            }
        }
        const cell = key(0, 0)
        if (!buckets.has(cell)) buckets.set(cell, [])
        buckets.get(cell).push(vertices.length)
        return vertices.push(point) - 1
    }
    return {index, vertices}
}

function support([a, b, c]) {
    const [x, y, z] = b.map((v, i) => v - a[i])
    const [u, v, w] = c.map((v, i) => v - a[i])
    return z * u !== x * w && Math.abs(z * u - x * w) * Math.sqrt(3) >= Math.hypot(x * v - y * u, y * w - z * v)
}

function contours(triangles, weld = false) {
    const {index, vertices} = outlineIndex(weld)
    const edges = new Map()
    const unseen = new Set()
    for (const triangle of triangles) {
        if (!support(triangle)) continue
        const ids = triangle.map(index)
        if (new Set(ids).size !== 3) continue
        const face = []
        for (let i = 0; i < 3; i++) {
            const a = ids[i], b = ids[(i + 1) % 3]
            const key = Math.min(a, b) + ',' + Math.max(a, b)
            if (!edges.has(key)) edges.set(key, {a, b, faces: []})
            const edge = edges.get(key)
            edge.faces.push(face)
            face.push(edge)
        }
        unseen.add(face)
    }
    const sections = []
    for (const first of unseen) {
        const pending = new Set([first])
        const border = new Map()
        const link = (a, b) => {
            if (!border.has(a)) border.set(a, [])
            border.get(a).push(b)
        }
        for (const face of pending) {
            unseen.delete(face)
            for (const {a, b, faces} of face) {
                if (faces.length === 1) {
                    link(a, b)
                    link(b, a)
                }
                for (const f of faces) pending.add(f)
            }
        }
        const loop = []
        const remaining = new Set(border.keys())
        let current = border.keys().next().value
        while (remaining.delete(current)) {
            loop.push(vertices[current])
            current = border.get(current).find(p => remaining.has(p))
        }
        const complex = remaining.size > 0 || [...border.values()].some(v => v.length !== 2)
        sections.push({loop: loop.length ? loop : [vertices[first[0].a]], complex})
    }
    return sections
}

function rail(points) {
    const arc = [0]
    for (let i = 1; i < points.length; i++) arc.push(arc[i - 1] + distance(points[i - 1], points[i]))
    const length = arc.at(-1)
    let i = 1
    function at(t) {
        const d = t * length
        while (i < points.length - 1 && arc[i] < d) i++
        while (i > 1 && arc[i - 1] > d) i--
        return interpolate(points[i - 1], points[i], (d - arc[i - 1]) / (arc[i] - arc[i - 1]))
    }
    return {length, at}
}

function sides(loop, quality) {
    const turns = loop.map((p, i) => {
        const a = loop.at(i - 1), b = loop[(i + 1) % loop.length]
        const cosine = ((p[0] - a[0]) * (b[0] - p[0]) + (p[2] - a[2]) * (b[2] - p[2])) / (distance(p, a) * distance(p, b))
        return {i, cosine}
    }).sort((a, b) => a.cosine - b.cosine)
    if (turns.length < 4 || turns.some(t => !Number.isFinite(t.cosine))) {
        quality.push('Контур без четырёх углов')
        return
    }
    let corners = turns.slice(0, 4).map(t => t.i)
    if (turns[3].cosine > .94 || turns[4]?.cosine < .7) {
        quality.push('Сложный контур')
        corners = findEnds(loop, turns.slice(0, 16))
    }
    corners.sort((a, b) => a - b)
    const paths = corners.map((i, n) => n === 3 ? loop.slice(i).concat(loop.slice(0, corners[0] + 1)) : loop.slice(i, corners[n + 1] + 1))
    const lengths = paths.map(p => rail(p).length)
    const i = lengths[0] + lengths[2] > lengths[1] + lengths[3] ? 0 : 1
    if (lengths[i] && lengths[i + 2]) return [rail(paths[i]), rail(paths[i + 2].reverse())]
    quality.push('Вырожденная полоса')
}

function findEnds(loop, candidates) {
    const arc = [0]
    for (const [i, p] of loop.entries()) arc.push(arc[i] + distance(p, loop[(i + 1) % loop.length]))
    const perimeter = arc.at(-1)
    const gap = (a, b) => Math.min(Math.abs(arc[a] - arc[b]), perimeter - Math.abs(arc[a] - arc[b]))
    let best = -Infinity, ends
    for (const a of candidates) {
        for (const b of candidates) {
            const score = (gap(a.i, b.i) + distance(loop[a.i], loop[b.i])) / perimeter - .04 * (a.cosine + b.cosine)
            if (a !== b && score > best) {
                best = score
                ends = [a.i, b.i]
            }
        }
    }
    for (const a of ends.slice()) {
        const cost = b => gap(a, b.i) / perimeter + .06 * Math.max(0, b.cosine)
        const closest = candidates.filter(b => !ends.includes(b.i)).sort((b, c) => cost(b) - cost(c))[0]
        ends.push(candidates.find(t => t.i === a).cosine < -.9 ? a : closest.i)
    }
    return ends
}

function longitudinal(values, step) {
    const radius = 500 / step
    const residual = []
    const peaks = []
    let sum = 0, missing = 0, peak = -Infinity, trough = Infinity
    let rising = false
    for (let i = 0; i < values.length; i++) {
        const old = i - 2 * radius - 1
        sum += (values[i] ?? 0) - (values[old] ?? 0)
        missing += Number(values[i] === null) - Number(values[old] === null)
        if (i < 2 * radius) continue
        if (missing > radius * .12 || values[i - radius] === null) {
            residual.push(null)
            if (missing > radius * .12) {
                rising = false
                trough = Infinity
            }
            continue
        }
        const value = (values[i - radius] - sum / (2 * radius + 1 - missing)) * 1000
        residual.push(round(value))
        if (value < trough) trough = value
        if (!rising && value > trough + 1.5) {
            peak = value
            rising = true
        }
        if (rising && value > peak) {
            peak = value
        }
        if (rising && value < peak - 1.5) {
            peaks.push({position: i, height: peak - trough})
            rising = false
            trough = value
        }
    }
    const periods = peaks.slice(1).map((p, i) => (p.position - peaks[i].position) * step)
    const pitch = median(periods)
    const regular = periods.filter(v => Math.abs(v - pitch) <= pitch * .15).length
    const periodic = regular >= 4 && regular >= periods.length * .75 && pitch * regular >= values.length * step * .45
    const magnitudes = residual.filter(v => v !== null).map(Math.abs)
    return {
        pitchMm: periodic ? pitch : null, toothMm: periodic ? median(peaks.map(p => p.height)) : null,
        maxMm: magnitudes.reduce((max, v) => Math.max(v, max), 0),
        samples: magnitudes.length, residualMm: residual.slice(0, 500)
    }
}

function profileLine(values, fraction) {
    const fine = longitudinal(values, 10)
    const coarse = longitudinal(values.filter((_, i) => i % 2 === 0), 20)
    return {fraction, ...fine, coarse: {samples: coarse.samples, pitchMm: coarse.pitchMm, toothMm: coarse.toothMm, maxMm: coarse.maxMm}}
}

function measure({loop, complex}, sample) {
    const quality = []
    if (complex) quality.push('Разветвление или отверстие')
    const rails = sides(loop, quality)
    const classification = 'нужна ручная проверка'
    if (!rails) return {start: loop[0], end: loop.at(-1), classification, quality, lines: []}
    const [left, right] = rails
    const length = (left.length + right.length) / 2
    const count = Math.floor(length * 100)
    const center = t => interpolate(left.at(t), right.at(t), .5)
    const values = [[], [], []]
    const fractions = [.2, .5, .8]
    const widths = [], slopes = [], heights = [[], []], crowns = []
    const roadHits = [0, 0]
    let valid = 0
    for (let i = 0; i <= count; i++) {
        const t = i / (length * 100)
        const a = left.at(t), b = right.at(t)
        const width = distance(a, b)
        const at = fraction => {
            const [x, , z] = interpolate(a, b, fraction)
            return sample(x, z)
        }
        const row = fractions.map(fraction => {
            const hit = at(fraction)
            return hit && hit.isOwn !== false && ['KERB', 'CURB', 'BUMP'].includes(hit.key) ? hit.height : null
        })
        row.forEach((v, n) => values[n].push(v))
        if (row.includes(null) || !width) continue
        valid++
        if (i % 10) continue
        const p = center(Math.max(0, t - .5 / length))
        const q = center(Math.min(1, t + .5 / length))
        const span = Math.abs((q[0] - p[0]) * (b[2] - a[2]) - (q[2] - p[2]) * (b[0] - a[0])) / distance(p, q)
        if (!(span > .01)) continue
        widths.push(span)
        slopes.push(100 * (row[2] - row[0]) / (.6 * span))
        crowns.push(1000 * (row[1] - (row[0] + row[2]) / 2))
        for (const side of [0, 1]) {
            const road = at(side + (side ? 1 : -1) * .06 / width)
            if (road?.key !== 'ROAD') continue
            roadHits[side]++
            for (const h of row) heights[side].push(1000 * (h - road.height))
        }
    }
    const near = Number(roadHits[1] > roadHits[0])
    if (near) values.reverse()
    const lines = values.map((v, i) => profileLine(v, fractions[i]))
    const height = heights[near]
    const heightMm = height.length ? [
        round(height.reduce((a, b) => Math.min(a, b))), round(height.reduce((a, b) => Math.max(a, b)))
    ] : null
    const slope = median(slopes)
    const coverage = round(valid / (count + 1))
    if (coverage < .97) quality.push('Часть сечений вне опоры')
    const periodic = lines.filter(l => l.pitchMm && l.coarse.pitchMm &&
        Math.abs(l.pitchMm - l.coarse.pitchMm) < l.pitchMm * .1 &&
        Math.abs(l.toothMm - l.coarse.toothMm) < l.toothMm * .3)
    const pitch = median(periodic.map(l => l.pitchMm))
    const ribbed = periodic.length >= 2 && periodic.every(l => Math.abs(l.pitchMm - pitch) < pitch * .15)
    const smooth = length >= 2 && lines.every(l => l.samples >= .8 * (count - 100) && l.maxMm < 1.5 &&
        l.coarse.samples >= .4 * (count - 100) && l.coarse.maxMm < 1.5)
    const bump = length < 4 && median(crowns) > 15
    let result = classification
    if (!quality.length) {
        if (ribbed) result = 'рифление уже есть'
        else if (bump) result = 'отдельный выступ'
        else if (smooth) result = 'гладкая опора'
        else quality.push('Нет устойчивого совпадения профилей')
    }
    const roadKnown = roadHits[near] > 1.5 * roadHits[1 - near]
    if (!roadKnown) quality.push('Сторона ROAD не определена')
    return {
        start: center(0), end: center(1),
        classification: result, quality, coverage, lengthM: round(length), widthM: median(widths),
        roadEdge: roadKnown ? [rails[near].at(0), rails[near].at(1)] : null,
        heightMm, slopePercent: near && slope !== null ? -slope : slope,
        pitchMm: ribbed ? pitch : null, toothMm: ribbed ? median(periodic.map(l => l.toothMm)) : null,
        lines
    }
}

export function kerbProfiles(triangles, sample) {
    const exact = contours(triangles)
    const welded = exact.length > 1 ? contours(triangles, true) : exact
    const sections = welded.length && welded.length < exact.length ? welded : exact
    if (!sections.length && triangles.length) {
        return [{start: triangles[0][0], end: triangles.at(-1)[2], classification: 'нужна ручная проверка',
            quality: ['Нет опорного контура'], lines: []}]
    }
    return sections.map(section => measure(section, sample))
}
