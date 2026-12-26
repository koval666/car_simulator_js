import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { heightSampler } from './lap.mjs'
import { readCenterline } from './roadSections.mjs'

const tsukuba = 'references/ddm_gts_tsukuba/'
const moscow = 'references/tracks/moscow_raceway/content/tracks/moscow_raceway/layout_'
const togliatti = 'references/tracks/Togliatti Ring/content/tracks/togliatti_ring_smp/layout_race'
const sochi = 'references/tracks/Sochi Autodrom/content/tracks/sochi_autodrom/layout_'
const layouts = new Map([
    ['tsukuba', tsukuba + 'full'],
    ['tsukuba-short', tsukuba + 'short'],
    ['kazan', 'references/tracks/kazan_ring/content/tracks/kazan_ring/layout_race'],
    ['moscow', moscow + 'gp'],
    ['moscow-race', moscow + 'race'],
    ['moscow-sprint', moscow + 'sprint'],
    ['togliatti', togliatti],
    ['togliatti-chicane', togliatti + '_chicane'],
    ['sochi', sochi + 'race'],
    ['sochi-short', sochi + 'short']
])

function convert(slug) {
    const layout = layouts.get(slug)
    if (!layout) throw new Error('Нет линии для ' + slug)

    const root = 'public/tracks/' + slug + '/'
    const { course } = JSON.parse(readFileSync(root + 'manifest.json', 'utf8'))
    const surface = readFileSync(root + 'surface.bin')
    const height = heightSampler(new Float32Array(surface.buffer, surface.byteOffset, surface.byteLength / 4))
    const data = readFileSync(layout + '/ai/fast_lane.ai')
    const count = course.corridor.length / 4
    const points = readCenterline(data, 'fast', count)
    const extra = 20 + count * 20
    const line = Buffer.alloc(count * 16)
    for (const [i, { x, z }] of points.entries()) {
        const pace = data.readFloatLE(extra + i * 72)
        if (!(pace > 0 && pace < 150)) throw new Error('Проверьте темп ' + slug + ' у ' + i)
        line.writeFloatLE(x, 16 * i)
        line.writeFloatLE(height(x, z), 16 * i + 4)
        line.writeFloatLE(z, 16 * i + 8)
        line.writeFloatLE(pace, 16 * i + 12)
    }
    writeFileSync('src/multiplayer/lines/' + slug + '.bin', line)
}

mkdirSync('src/multiplayer/lines', { recursive: true })
if (process.argv[2]) convert(process.argv[2])
else for (const slug of layouts.keys()) convert(slug)
