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
    readLine, prepareSections, smoothSections, adjustMap, simplify: .06, maxError: .15
}, slug)
