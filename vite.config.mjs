import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { defineConfig, loadEnv } from 'vite'

const track = 'tracks/tsukuba/'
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
            return existsSync('public/' + track + 'manifest.json')
                ? html.replace('id="track-choice" hidden', 'id="track-choice"')
                : html
        },
        generateBundle() {
            for (const { name, source } of model.files) {
                this.emitFile({ type: 'asset', fileName: model.directory + name, source })
            }

            const manifest = JSON.parse(readFileSync('public/' + track + 'manifest.json', 'utf8'))
            for (const name of ['manifest.json', ...Object.values(manifest.files).map(file => file.path)]) {
                const fileName = track + name
                this.emitFile({ type: 'asset', fileName, source: readFileSync('public/' + fileName) })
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
