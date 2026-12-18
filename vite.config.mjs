import { existsSync } from 'node:fs'
import { defineConfig } from 'vite'

export default defineConfig(({ command, mode }) => {
    const local = command === 'serve' || mode === 'track'
    if (!local) return { publicDir: false }
    return {
        plugins: [{
            name: 'local-track-choice',
            transformIndexHtml(html) {
                return existsSync('public/tracks/tsukuba/manifest.json')
                    ? html.replace('id="track-choice" hidden', 'id="track-choice"')
                    : html
            }
        }]
    }
})
