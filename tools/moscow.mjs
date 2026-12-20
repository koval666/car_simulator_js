import { convertSmp } from './smp.mjs'

const root = 'references/tracks/moscow_raceway/content/tracks/moscow_raceway'
const profiles = {
    moscow: ['gp', 'GP', 3899],
    'moscow-race': ['race', 'Race', 3877],
    'moscow-sprint': ['sprint', 'Sprint', 2594]
}
const slug = process.argv[2] ?? 'moscow'
if (!Object.hasOwn(profiles, slug)) throw new Error('Нет профиля ' + slug)
const [variant, title, meters] = profiles[slug]
const extra = variant === 'race' ? 'fim_conys.kn5,windows.kn5,fim_walls.kn5' : 'windows.kn5'
const expected = 'moscow_raceway.kn5,layout_' + variant + '.kn5,1.kn5,2.kn5,3.kn5,4.kn5,10.kn5,' + extra
const skip = new Set(['PHY', 'groove', 'blend_mask', 'blend_mask2', 'blend_mask3', 'van_4', 'truck',
    'servicecar', 'hino', 'mat_kamaz5490', 'helicopter', 'Material #714', 'Props_pitlane', 'DRIVER_Suit', 'Pannello_Skin_00'])
const masks = new Set(['line', 'logo2'])
const transparent = new Set(['fence', 'glass_t', 'Translucent_Glass_Blue'])
const closedRoads = new Set(variant === 'sprint' ? [] : ['22ROAD20.035', '22ROAD20.036'])
if (variant === 'race') closedRoads.add('22ROAD20.037')

function alignSeam(face) {
    // Между 02ROAD01.005 и 22ROAD20.003 есть щель до 1,5 мм из-за разного шага вершин.
    for (let i = 0; i < 9; i += 3) {
        const x = face[i], z = face[i + 2]
        const edge = 337.62952 + (x - 303.29913) * .52813 / .86325
        if (Math.abs(z - edge) > .01) continue
        face[i + 2] = Math.max(z, edge + (x > 301 && x < 309 ? .002 : .0003))
    }
}

function adjustMap(name, data) {
    const factors = {
        'road_main_d.dds': [.59, .62, .64],
        'asphalt.dds': [.59, .57, .59],
        'grass.dds': [.55, .56, .44]
    }[name]
    if (!factors) return
    for (let i = 0; i < data.length; i += 4) {
        for (let j = 0; j < 3; j++) data[i + j] = Math.round(data[i + j] * factors[j])
    }
}

function limitBranches(points) {
    // На развилках луч AI уходит вдоль соседней ветки вплоть до нулевого отсчёта.
    const reliable = p => p.left > 0 && p.right > 0 && p.left + p.right <= 15.5
    const start = points.findIndex(reliable)
    if (start < 0) throw new Error('Нет опорных сечений Moscow Raceway')
    const at = i => points[i % points.length]
    let last = start
    for (let i = start + 1; i <= start + points.length; i++) {
        if (!reliable(at(i))) continue
        for (let j = last + 1; j < i; j++) {
            const t = (j - last) / (i - last)
            for (const side of ['left', 'right']) {
                const width = at(last)[side] * (1 - t) + at(i)[side] * t
                at(j)[side] = Math.min(at(j)[side] || Infinity, width)
            }
        }
        last = i
    }
}

await convertSmp({
    root, id: 'moscow', variant, expected, title, meters, direction: 'counterclockwise',
    skip, masks, transparent, asphaltName: 'roads', grassNames: ['grass2', 'gras1'],
    sandName: 'sand1', adjustMap, simplify: .09, maxError: .1, limitBranches,
    closedRoads, seamMesh: '02ROAD01.005', alignSeam
}, slug)
