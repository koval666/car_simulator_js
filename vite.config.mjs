import { courseMap } from './src/timing/courseMap.ts'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { defineConfig, loadEnv } from 'vite'

const { version } = JSON.parse(readFileSync('package.json', 'utf8'))

function catalog(local) {
    const tracks = JSON.parse(readFileSync('src/world/tracks/tracks.json', 'utf8'))
    if (local) {
        for (const slug of readdirSync('public/tracks')) {
            const path = 'public/tracks/' + slug + '/track.json'
            if (existsSync(path)) tracks.push(JSON.parse(readFileSync(path, 'utf8')))
        }
    }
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
    for (const { id, slug, name, length } of configurations) {
        if (!Number.isFinite(length) || length <= 0 || !slug || !/^[a-z0-9-]+$/.test(slug) || !id || !name || ids.has(id) || slugs.has(slug)) {
            throw new Error('Некорректная запись каталога трасс ' + slug)
        }
        ids.add(id)
        slugs.add(slug)
    }
    return tracks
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
    const tracks = catalog(command === 'serve')
    const configurations = tracks.flatMap(track => track.configurations)
    const localCatalog = {
        name: 'local-track-catalog',
        apply: 'serve',
        enforce: 'pre',
        load(id) {
            if (id.endsWith('/src/world/tracks/tracks.json')) return JSON.stringify(tracks)
        }
    }
    const model = gr86Package(command === 'build')
    const revision = process.env.GITHUB_SHA?.slice(0, 12) ||
        (command === 'serve' ? 'dev' : 'local') + '-' + new Date().toISOString()
    const markup = {
        name: 'simulator-markup',
        transformIndexHtml: {
            order: 'pre',
            handler(html) {
                return html.replace(/^ +<template data-fragment="([a-zA-Z]+)"><\/template>/gm, (_, name) =>
                    readFileSync('src/ui/markup/' + name + '.html', 'utf8').trimEnd())
            }
        }
    }
    const resources = {
        name: 'simulator-resources',
        transformIndexHtml(html) {
            if (!html.includes('id="track-previews"')) return html
            const previews = {}
            for (const { id, slug } of configurations) {
                const path = 'public/tracks/' + slug + '/manifest.json'
                if (!existsSync(path)) continue
                const manifest = JSON.parse(readFileSync(path, 'utf8'))
                if (id !== manifest.id) throw new Error('Неверный пакет для ' + slug)
                const { course, physicsVersion } = manifest
                const [x, z, u, v] = course.gates[0]
                previews[slug] = {
                    ...courseMap(course, Math.max(1, Math.floor(course.corridor.length / 1200))),
                    physicsVersion, x: (x + u) / 2, z: (z + v) / 2
                }
            }
            return html.replace('id="track-previews">', () => 'id="track-previews">' +
                JSON.stringify(previews).replaceAll('<', '\\u003c'))
        },
        generateBundle() {
            this.emitFile({
                type: 'asset', fileName: 'licenses/Exo-2.txt',
                source: readFileSync('node_modules/@fontsource/exo-2/LICENSE')
            })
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
            'import.meta.env.VITE_GAME_VERSION': JSON.stringify(version),
            __GAME_VERSION__: JSON.stringify(version + ' (' + revision + ')')
        },
        optimizeDeps: { entries: ['index.html', 'tools/track-inspect.html'] },
        server: {
            host: '127.0.0.1',
            port: 5173,
            strictPort: true,
            allowedHosts: [loadEnv(mode, process.cwd(), 'DEV_ALLOWED_HOST').DEV_ALLOWED_HOST].filter(Boolean)
        },
        build: { copyPublicDir: false },
        plugins: [localCatalog, markup, resources]
    }
})
