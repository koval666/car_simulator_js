import { convertSmp } from './smp.mjs'

const root = 'references/tracks/kazan_ring/content/tracks/kazan_ring'
const profiles = {
    kazan: ['race', 'Race', 'layout_race.kn5,kazan_ring.kn5,1.kn5,2.kn5,4.kn5,3.kn5'],
    'kazan-winter': ['winter', 'Winter', 'layout_race.kn5,layout_winter.kn5,1_w.kn5,2.kn5,4.kn5,snow.kn5']
}
const slug = process.argv[2] ?? 'kazan'
if (!Object.hasOwn(profiles, slug)) throw new Error('Нет профиля ' + slug)
const [variant, title, expected] = profiles[slug]
const winter = variant === 'winter'
const winterGrip = {
    ROAD: .35, PITS: .35, KERB: .24, CONCRETE: .3, CUTOUT: .3, GRASS: .28, SAND: .28, SNOW: .28
}

const skip = new Set(['PHY', 'PHY.001', 'light_glow', 'groove', 'blend_gd', 'blend_snow', 'blend_gravel', 'blend_grass',
    'van_4', 'hino', 'mat_kamaz5490', 'helicopter', 'Material #714', 'Props_pitlane', 'DRIVER_Suit', 'Pannello_Skin_00'])
const masks = new Set(['line', 'line2', 'marks', 'logo2', 'tab', 'flag_2'])
const transparent = new Set(['fence', 'fence_b', 'glass_t', 'box_windows', 'set'])

function selectFaces({material, name, indices}) {
    if (material.name !== 'track_banner') return indices
    if (name !== 'banner_constr.001' || indices.length !== 72) throw new Error('Проверьте щит ' + name)
    // За наружными панелями на расстоянии 6 см находятся зеркальные копии.
    return indices.filter((_, i) => i < 12 || i >= 24)
}

function adjustMap(name, data) {
    const factors = {
        'road_main_d.dds': [.59, .62, .64],
        'asphalt.dds': [.59, .57, .59],
        'env_spec_a.dds': [.54, .54, .54],
        'road_winter.dds': [.41, .4, .4],
        'grass.dds': [.55, .56, .44]
    }[name]
    if (!factors) return
    for (let i = 0; i < data.length; i += 4) {
        for (let j = 0; j < 3; j++) data[i + j] = Math.round(data[i + j] * factors[j])
    }
}

await convertSmp({
    root, id: 'kazan', variant, expected, title, grip: winter ? winterGrip : undefined, winter,
    direction: 'anti-clockwise', meters: 3434, catalogLength: 3476, skip, masks, transparent, asphaltName: 'road_main',
    preserveUV: new Set(['sponsors']), selectFaces,
    grassNames: ['grass', 'Background'], sandName: 'sand', adjustMap, simplify: .2
}, slug)
