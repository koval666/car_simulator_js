import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { defineConfig, loadEnv } from 'vite'

const tracks = JSON.parse(readFileSync('src/tracks.json', 'utf8'))
const trackIds = new Set(['parking'])
for (const { id, name, configurations } of tracks) {
    if (!id || !name || trackIds.has(id) || !Array.isArray(configurations) || !configurations.length) {
        throw new Error('Некорректная трасса ' + id)
    }
    trackIds.add(id)
}
const configurations = tracks.flatMap(track => track.configurations)
const ids = new Set()
const slugs = new Set()
for (const { id, slug, name } of configurations) {
    if (!slug || !/^[a-z0-9-]+$/.test(slug) || !id || !name || ids.has(id) || slugs.has(slug)) {
        throw new Error('Некорректная запись каталога трасс ' + slug)
    }
    ids.add(id)
    slugs.add(slug)
}
const car = 'cars/gr86/'

function gr86Package(build) {
    if (!build) return { directory: car, files: [] }

    const files = ['exterior.glb', 'interior.glb'].map(name => ({
        name, source: readFileSync('public/' + car + name)
    }))
    const hash = createHash('sha256')
    for (const file of files) hash.update(file.source)
    const directory = car + hash.digest('hex').slice(0, 16) + '/'
    return { directory, files }
}

export default defineConfig(({ mode, command }) => {
    const model = gr86Package(command === 'build')
    const resources = {
        name: 'simulator-resources',
        transformIndexHtml(html) {
            return configurations.some(({ slug }) => existsSync('public/tracks/' + slug + '/manifest.json'))
                ? html.replace('id="track-choice" hidden', 'id="track-choice"')
                : html
        },
        generateBundle() {
            for (const fileName of ['game.webmanifest', 'yagonka.png']) {
                this.emitFile({ type: 'asset', fileName, source: readFileSync('public/' + fileName) })
            }

            for (const { name, source } of model.files) {
                this.emitFile({ type: 'asset', fileName: model.directory + name, source })
            }

            for (const { id, slug } of configurations) {
                const directory = 'tracks/' + slug + '/'
                const manifestPath = directory + 'manifest.json'
                const data = readFileSync('public/' + manifestPath)
                const manifest = JSON.parse(data.toString('utf8'))
                if (manifest.id !== id) throw new Error('Неверный пакет для ' + slug)
                this.emitFile({ type: 'asset', fileName: manifestPath, source: data })
                for (const { path: name, bytes, sha256 } of Object.values(manifest.files)) {
                    if (!/^[\w-]+\.(bin|jpg|ktx2)$/.test(name)) throw new Error('Недопустимое имя файла ' + name)
                    const fileName = directory + name
                    const source = readFileSync('public/' + fileName)
                    if (source.length !== bytes || createHash('sha256').update(source).digest('hex') !== sha256) {
                        throw new Error('Файл не соответствует манифесту ' + fileName)
                    }
                    this.emitFile({ type: 'asset', fileName, source })
                }
            }
        }
    }

    return {
        define: {
            __GR86_PATH__: JSON.stringify(model.directory),
            __GAME_VERSION__: JSON.stringify(process.env.GITHUB_SHA?.slice(0, 12) ||
                (command === 'serve' ? 'dev' : 'local') + '-' + new Date().toISOString())
        },
        server: {
            host: '127.0.0.1',
            port: 5173,
            strictPort: true,
            allowedHosts: [loadEnv(mode, process.cwd(), 'DEV_ALLOWED_HOST').DEV_ALLOWED_HOST].filter(Boolean)
        },
        build: { copyPublicDir: false },
        plugins: [resources]
    }
})
