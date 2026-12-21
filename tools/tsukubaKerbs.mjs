function centerDistance(a, b) {
    return Math.hypot(a[0] + a[2] - b[0] - b[2], a[1] + a[3] - b[1] - b[3]) / 2
}

function exitStrip({vertices, uv}, includes, count) {
    const edges = new Map()
    for (let i = 0; i < uv.length / 2; i++) {
        const u = Math.round(uv[2 * i] * 1e4) / 1e4
        const v = Math.round(uv[2 * i + 1] * 1e4) / 1e4
        const x = vertices[3 * i], z = vertices[3 * i + 2]
        if ((v !== 0 && v !== 1) || !includes(x, z)) continue
        if (!edges.has(u)) edges.set(u, [])
        const point = edges.get(u)[v]
        if (point && (point[0] !== x || point[1] !== z)) throw new Error('Неоднозначная кромка Tsukuba при U=' + u)
        edges.get(u)[v] = [x, z]
    }

    const stations = [...edges.keys()].sort((a, b) => a - b)
    if (stations.length !== count) throw new Error('Проверьте число сечений поребрика Tsukuba')
    const sections = []
    const lengths = []
    let length = 0
    for (const u of stations) {
        const [a, b] = edges.get(u)
        if (!a || !b) throw new Error('Нет кромки поребрика Tsukuba при U=' + u)
        const current = [...a, ...b]
        const previous = sections.at(-1)
        if (previous) {
            const d = centerDistance(current, previous)
            const steps = Math.ceil(d)
            for (let i = 1; i < steps; i++) {
                sections.push(previous.map((v, j) => v + (current[j] - v) * i / steps))
            }
            length += d
        }
        lengths.push(length)
        sections.push(current)
    }

    // У 328.dds четыре цветные полосы на период. Постоянный шаг даёт небольшой
    // дрейф относительно UV, поэтому делим максимальную ошибку между концами.
    const u0 = stations[0]
    const pitch = length / (4 * (stations.at(-1) - u0))
    const drift = stations.map((u, i) => lengths[i] - 4 * (u - u0) * pitch)
    const offset = (Math.max(...drift) + Math.min(...drift)) / 2
    const phase = ((Math.ceil(4 * u0 - .5) + .5 - 4 * u0) * pitch + offset + pitch) % pitch
    if (drift.some(d => Math.abs(d - offset) > .01)) throw new Error('Фаза поребрика расходится с UV')
    return {sections, pitch, phase, height: .006}
}

export function tsukubaKerbs(mesh) {
    if (mesh.material.textures.txDiffuse !== '328.dds') throw new Error('Проверьте рисунок поребриков Tsukuba')
    return [
        exitStrip(mesh, (x, z) => x > -.9 && x < 50.1 && z < -95 && z > -102, 16),
        exitStrip(mesh, (x, z) => x > -222 && x < -202 && z > -45 && z < -41, 6)
    ]
}
