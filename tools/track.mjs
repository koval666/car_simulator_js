import { readFileSync } from 'node:fs'
import { inspectWalls } from './inspectWalls.mjs'

const layout = process.argv[2] ?? 'full'
const layouts = ['full', 'short', 'kazan', 'kazan-winter', 'moscow', 'moscow-race', 'moscow-sprint',
    'togliatti', 'togliatti-chicane', 'sochi', 'sochi-short', 'elrio-samara', 'argamak']
if (process.argv.length > 3 || !(layouts.includes(layout) || layout === '--walls')) {
    throw new Error('Укажите --walls или конфигурацию из списка ' + layouts.join(', '))
}
if (layout === '--walls') {
    const tracks = JSON.parse(readFileSync('src/world/tracks/tracks.json', 'utf8'))
    for (const track of tracks) {
        for (const entry of track.configurations) {
            const bytes = readFileSync('public/tracks/' + entry.slug + '/walls.bin')
            if (bytes.byteLength % 36) throw new Error('Повреждены границы ' + entry.slug)
            inspectWalls(entry.id, new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4))
        }
    }
} else if (layout.startsWith('kazan')) await import('./kazan.mjs')
else if (layout.startsWith('moscow')) await import('./moscow.mjs')
else if (layout.startsWith('togliatti')) await import('./togliatti.mjs')
else if (layout.startsWith('sochi')) await import('./sochi.mjs')
else if (layout === 'elrio-samara') await import('./elrio.mjs')
else if (layout === 'argamak') await import('./argamak.mjs')
else await import('./tsukuba.mjs')
