import { Vector3 } from 'three'
import { convertSmp } from './smp.mjs'
import { readCenterline, limitByWalls, smoothSections } from './roadSections.mjs'

const root = 'references/tracks/Sochi Autodrom/content/tracks/sochi_autodrom'
const slug = process.argv[2] ?? 'sochi'
const short = slug === 'sochi-short'
if (!short && slug !== 'sochi') throw new Error('Нет профиля ' + slug)
const variant = short ? 'short' : 'race'
const expected = ['sochi_autodrom', 'layout_' + variant, '1', '2', 'sa_flags_anim', 'sa_iceberg_park',
    'sa_tribuna', short ? '7' : '6', 'at_park', '10', '8', 'sa_bogatir', 'sa_tree', 'sa_mountains',
    short ? 'short_walls' : 'long_walls', short ? 'phygital' : 'banners', 'sa_icecube', 'sa_akademia1',
    'sa_hockeyrinks'].map(name => name + '.kn5').join()
const skip = new Set(['PHY', 'groove', 'van_4', 'mat_kamaz5490', 'Material #714', 'hino', 'light_glow',
    'helicopter', 'Props_pitlane', 'DRIVER_Suit', 'Pannello_Skin_00'])

const preserveUV = new Set(['road_painted', 'sponsors', 'sponsors_fix', 'sponsors_fence', 'brigde_banner1',
    'banner_fij', 'banner_fij_fix', 'banner_siniy', 'banner_dlinnyi', 'banner_ramp', 'banner_svetofor'])

function separatePanels(mesh) {
    const {indices, vertices, material, name} = mesh
    const race = material.name === 'sponsors' && name === 'Plane.059'
    if (!race && material.name !== 'banner_siniy') return
    if (race && indices.length !== 36612) throw new Error('Проверьте разбиение ' + name)

    // У Plane.059 за лицевыми гранями идут изнанка и торцы. На швах UV вершины продублированы.
    // При допуске стен 25 мм край бетона заходит в щит Race на 30 мм, в Short на 8 мм.
    const offset = race ? .045 : .025
    const end = race ? 9552 : indices.length
    const offsets = new Map()
    const point = i => new Vector3().fromArray(vertices, 3 * indices[i])
    const key = p => [p.x, p.y, p.z].join()
    for (let i = 0; i < end; i += 3) {
        const a = point(i), b = point(i + 1), c = point(i + 2)
        const normal = b.clone().sub(a).cross(c.clone().sub(a))
        // Узкие торцы между секциями не должны отклонять щит вбок.
        if (race && normal.lengthSq() < .64) continue
        normal.normalize()
        for (const p of [a, b, c]) {
            const id = key(p)
            if (!offsets.has(id)) offsets.set(id, new Vector3())
            offsets.get(id).add(normal)
        }
    }
    const p = new Vector3()
    for (let i = 0; i < vertices.length; i += 3) {
        p.fromArray(vertices, i)
        const normal = offsets.get(key(p))
        if (normal) p.addScaledVector(normal.normalize(), offset).toArray(vertices, i)
    }
}

function selectFaces({material, name, indices}) {
    if (material.name !== 'brigde_banner1') return indices
    // На Short поверх штатных щитов установлены панели из phygital.kn5.
    if (short && ['Cube.031', 'Most.009', 'banner_constr_SUB1', 'banner_constr.001_SUB1'].includes(name)) return []

    // Двусторонний материал показывает зеркальную изнанку в 1–17 см от лицевой стороны.
    // У сечения 1112 стоят две рамы подряд. Оставляем только наружные панели пары.
    if (name === 'bridge1_banner01.001_SUB0') {
        if (indices.length !== 288) throw new Error('Проверьте панели ' + name)
        return indices.filter((_, i) => i >= 36 && i < 90 || i >= 198 && i < 252)
    }
    if (name === 'bridge1_frame03.002_SUB1') {
        if (indices.length !== 144) throw new Error('Проверьте рамы ' + name)
        return indices.filter((_, i) => i % 72 < 36)
    }
    if (/^banner_constr(?:\.00[123])?_SUB1$/.test(name)) {
        if (indices.length !== (name === 'banner_constr.003_SUB1' ? 144 : 72)) throw new Error('Проверьте щит ' + name)
        return indices.filter((_, i) => i % 72 < 12 || i % 72 >= 24)
    }
    return indices
}

function readLine(data, lane) {
    const count = lane === 'fast' ? (short ? 1474 : 3702) : (short ? 819 : 1154)
    return readCenterline(data, lane, count)
}

function prepareSections(points, walls) {
    if (!short) {
        // В этих сечениях AI проходит по поребрику или ближе 12 см к краю ROAD.
        const margins = [[168, 181, -.5], [663, 663, .3], [836, 838, .3], [1226, 1227, .3],
            [1932, 1934, .5], [2176, 2177, -.3], [2948, 2948, .3], [3174, 3176, -.3],
            [3418, 3418, -.3], [3560, 3561, .3]]
        for (const [first, last, offset] of margins) {
            for (let i = first - 4; i <= last + 4; i++) {
                const p = points[i]
                const shift = offset * Math.min(5, i - first + 5, last + 5 - i) / 5
                p.x -= p.dz * shift
                p.z += p.dx * shift
            }
        }
    }
    limitByWalls(points, walls, 17)
}

function adjustMap(name, data) {
    const scale = {'road_main_d.dds': .61, 'asphalt.dds': .58, 'grass.dds': .51}[name]
    if (!scale) return
    for (let i = 0; i < data.length; i += 4) {
        for (let j = 0; j < 3; j++) data[i + j] = Math.round(data[i + j] * scale)
    }
}

await convertSmp({
    root, id: 'sochi', variant, expected, title: short ? 'Short' : 'Race',
    meters: short ? 2286 : 5783, direction: 'clockwise',
    skip, masks: new Set(['line', 'logo2', 'marks']), transparent: new Set(['fence', 'fence_b', 'glass_t']),
    trees: '2.kn5', asphaltName: 'road_main', grassNames: ['grass'], surfaceKeys: {BUMP: 'KERB'},
    adjustDecor: separatePanels, materialErrors: {SCI_walls: .025},
    readLine, prepareSections, smoothSections, adjustMap, selectFaces, preserveUV, simplify: .06, maxError: .15
}, slug)
