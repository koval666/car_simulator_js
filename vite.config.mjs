import { existsSync, readFileSync } from 'node:fs'
import { defineConfig } from 'vite'

const track = 'tracks/tsukuba/'

export default defineConfig({
    build: { copyPublicDir: false },
    plugins: [{
        name: 'tsukuba-package',
        transformIndexHtml(html) {
            return existsSync('public/' + track + 'manifest.json')
                ? html.replace('id="track-choice" hidden', 'id="track-choice"')
                : html
        },
        generateBundle() {
            for (const name of ['manifest.json', 'scene.bin', 'surface.bin', 'walls.bin']) {
                const fileName = track + name
                this.emitFile({ type: 'asset', fileName, source: readFileSync('public/' + fileName) })
            }
        }
    }]
})
