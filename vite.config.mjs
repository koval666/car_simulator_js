import { sharedModels, vehicleGroups, vehicles } from './src/vehicle/catalog.ts'
import { courseMap } from './src/timing/courseMap.ts'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { defineConfig, loadEnv, transformWithEsbuild } from 'vite'
import { viteFiles } from './tools/viteFiles.mjs'
import { attachPhoneRelay, phoneRelayPath } from './tools/multiplayer/relay.js'
import { validateVehicleProfile } from './src/vehicle/profile.ts'

import tracks from './src/world/tracks/tracks.json' with { type: 'json' }

const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
const reserved = ['parking', 'bridge']
const trackIds = new Set(reserved)
for (const { id, name, configurations } of tracks) {
    if (!id || !name || trackIds.has(id) || !Array.isArray(configurations) || !configurations.length) {
        throw new Error('Некорректная трасса ' + id)
    }
    trackIds.add(id)
}
const configurations = tracks.flatMap(track => track.configurations)
const ids = new Set(reserved)
const slugs = new Set(reserved)
for (const { id, slug, name, length, allowedGroup, cutawayHeight } of configurations) {
    if (cutawayHeight !== undefined && !Number.isFinite(cutawayHeight)) {
        throw new Error('Проверьте высоту среза для ' + slug)
    }
    if (allowedGroup !== undefined && !vehicleGroups.get(allowedGroup)?.size) {
        throw new Error('Проверьте допуск машин для ' + slug)
    }
    if (!Number.isFinite(length) || length <= 0 || !slug || !/^[a-z0-9-]+$/.test(slug) || !id || !name || ids.has(id) || slugs.has(slug)) {
        throw new Error('Некорректная запись каталога трасс ' + slug)
    }
    ids.add(id)
    slugs.add(slug)
}
function multiplayerTracks() {
    const versions = {
        parking: { configuration: 'parking', trackVersion: 'parking-1' },
        bridge: { configuration: 'bridge', trackVersion: 'bridge-1' },
    }
    for (const { id, slug, allowedGroup } of configurations) {
        const path = 'public/tracks/' + slug + '/manifest.json'
        if (!existsSync(path)) continue
        const manifest = JSON.parse(readFileSync(path, 'utf8'))
        if (manifest.id !== id) throw new Error('Неверный пакет для ' + slug)
        versions[slug] = {
            configuration: id, trackVersion: manifest.physicsVersion,
            ...(allowedGroup && { pitCount: manifest.pitStarts.length })
        }
    }
    return versions
}

function packageModel(profile, build, models) {
    const shared = sharedModels.get(profile.id)
    if (shared) {
        const base = vehicles.find(item => item.id === shared)
        const model = models[shared]
        if (!base || !model || ['body', 'front', 'rear', 'presentation'].some(key =>
            JSON.stringify(profile[key]) !== JSON.stringify(base[key]))) {
            throw new Error('Проверьте совместимость общей модели ' + profile.id)
        }
        const camera = modelCamera(profile, 'public/cars/' + profile.id + '/', 'public/cars/' + shared + '/')
        if (JSON.stringify(camera.eye) !== JSON.stringify(model.view.eye) || camera.pitch !== model.view.pitch) {
            throw new Error('Проверьте положение камеры общей модели ' + profile.id)
        }
        return { view: model.view, files: [] }
    }

    const premium = profile === vehicles[0]
    const car = 'cars/' + (premium ? 'gr86' : profile.id) + '/'
    const camera = premium ? {} : modelCamera(profile, 'public/' + car)
    if (!build) return { view: { directory: car, ...camera }, files: [] }

    const files = ['exterior.glb', 'interior.glb', 'distant.glb', 'far.glb'].map(name => ({
        name, source: readFileSync('public/' + car + name)
    }))
    const hash = createHash('sha256')
    for (const file of files) hash.update(file.source)
    const directory = car + hash.digest('hex').slice(0, 16) + '/'
    return { view: { directory, ...camera }, files }
}

function localVehicle(path, development) {
    if (!path) return null
    if (!development) throw new Error('Локальный профиль автомобиля доступен только на стенде разработки')

    const profile = JSON.parse(readFileSync(path, 'utf8'))
    validateVehicleProfile(profile)
    return profile
}

function localCarModel(profile) {
    if (!profile || !/^[a-z0-9_-]+$/i.test(profile.id)) return null
    const directory = 'references/models/' + profile.id + '/'
    try {
        if (existsSync(directory + 'view.json')) return { directory, ...modelCamera(profile, directory) }
        if (vehicles.some(vehicle => vehicle.id === profile.id)) return null

        const car = 'cars/' + profile.id + '/'
        if (!existsSync('public/' + car + 'view.json')) return null
        return { directory: car, ...modelCamera(profile, 'public/' + car) }
    } catch (error) {
        console.warn(error)
        return null
    }
}

function modelCamera(profile, directory, parts = directory) {
    const metadata = directory + 'view.json'
    const { id, revision, eye, pitch } = JSON.parse(readFileSync(metadata, 'utf8'))
    if (id !== profile.id || revision !== profile.revision) {
        throw new Error('Модель не соответствует профилю, повторите конвертацию ' + profile.id)
    }
    if (!Array.isArray(eye) || eye.length !== 3 || !eye.every(Number.isFinite) || !Number.isFinite(pitch)) {
        throw new Error('Некорректная камера водителя в ' + metadata)
    }
    for (const part of ['exterior', 'interior', 'distant', 'far']) {
        if (!existsSync(parts + part + '.glb')) throw new Error('Нет части модели ' + parts + part)
    }
    return { eye, pitch }
}

export default defineConfig(({ mode, command, isPreview }) => {
    const vehicle = localVehicle(process.env.VEHICLE_PROFILE, command === 'serve' && !isPreview)
    const vehicleHash = vehicle ? createHash('sha256').update(JSON.stringify(vehicle)).digest('hex').slice(0, 20) : ''
    const { DEV_ALLOWED_HOST: host } = loadEnv(mode, process.cwd(), 'DEV_ALLOWED_HOST')
    const phoneRelay = command === 'serve' && !isPreview && Boolean(host) && {
        name: 'phone-check-relay',
        configureServer({ httpServer }) {
            if (httpServer) attachPhoneRelay(httpServer, host)
        }
    }
    const models = {}
    for (const profile of vehicles) {
        validateVehicleProfile(profile)
        if (models[profile.id]) throw new Error('Повтор автомобиля ' + profile.id)
        models[profile.id] = packageModel(profile, command === 'build', models)
    }
    const catalogHash = createHash('sha256').update(JSON.stringify(vehicles)).digest('hex').slice(0, 20)
    const revision = process.env.GITHUB_SHA?.slice(0, 12) ||
        (command === 'serve' ? 'dev' : 'local') + '-' + new Date().toISOString()
    const markup = {
        name: 'simulator-markup',
        transformIndexHtml: {
            order: 'pre',
            handler(html, context) {
                const page = html.replace(/^ +<template data-fragment="([a-zA-Z]+)"><\/template>/gm, (_, name) =>
                    readFileSync('src/ui/markup/' + name + '.html', 'utf8').trimEnd())
                // Chrome блокирует автофокус во вложенном документе.
                const embedded = context.originalUrl && new URL(context.originalUrl, 'http://localhost').searchParams.has('vehicleHost')
                return embedded ? page.replaceAll(' autofocus>', '>') : page
            }
        }
    }
    const startup = {
        name: 'game-startup',
        apply: 'build',
        transformIndexHtml: {
            order: 'post',
            async handler(html) {
                const entry = /<script type="module" crossorigin src="([^"]+)"><\/script>/
                const match = html.match(entry)
                if (!match) throw new Error('Не найден входной модуль игры')

                const path = 'src/app/gameVersion.ts'
                const source = readFileSync(path, 'utf8') +
                    `\nawait startGame("${version}", () => import("${match[1]}"))`
                const { code } = await transformWithEsbuild(source, path, { target: 'es2022', minify: true })
                return html.replace(entry, () => `<meta name="game-version" content="${version}">
  <script type="module">${code}</script>`)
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
                    ...courseMap(course),
                    physicsVersion, x: (x + u) / 2, z: (z + v) / 2
                }
            }
            return html.replace('id="track-previews">', () => 'id="track-previews">' +
                JSON.stringify(previews).replaceAll('<', '\\u003c'))
        },
        generateBundle() {
            this.emitFile({ type: 'asset', fileName: 'version.json', source: JSON.stringify({ version, revision }) })
            this.emitFile({
                type: 'asset', fileName: 'licenses/Exo-2.txt',
                source: readFileSync('node_modules/@fontsource/exo-2/LICENSE')
            })
            for (const fileName of ['game.webmanifest', 'yagonka.png', 'licenses/SMP-Racing-KazanRing.txt',
                'licenses/SMP-Racing-MoscowRaceway.txt',
                'licenses/SMP-Racing-TogliattiRing.txt',
                'licenses/SMP-Racing-SochiAutodrom.txt']) {
                this.emitFile({ type: 'asset', fileName, source: readFileSync('public/' + fileName) })
            }

            for (const { view, files } of Object.values(models)) {
                for (const { name, source } of files) {
                    this.emitFile({ type: 'asset', fileName: view.directory + name, source })
                }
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
            __DEFAULT_VEHICLE_ID__: JSON.stringify('smp_lada2108_t1600'),
            __CATALOG_HASH__: JSON.stringify(catalogHash),
            __VEHICLE_PROFILE__: JSON.stringify(vehicle),
            __VEHICLE_HASH__: JSON.stringify(vehicleHash),
            'import.meta.env.VITE_LOCAL_VEHICLE': JSON.stringify(vehicle ? '1' : '0'),
            __LOCAL_CAR_MODEL__: JSON.stringify(localCarModel(vehicle)),
            __CAR_MODELS__: JSON.stringify(Object.fromEntries(vehicles.map(({ id }) => [id, models[id].view]))),
            'import.meta.env.VITE_GAME_VERSION': JSON.stringify(version),
            'import.meta.env.VITE_ROOM_TRACKS': JSON.stringify(multiplayerTracks()),
            'import.meta.env.VITE_PHONE_RELAY': JSON.stringify(phoneRelay ? `wss://${host}${phoneRelayPath}` : ''),
            'import.meta.env.VITE_PHONE_STUN': JSON.stringify(phoneRelay ? 'stun:stun.l.google.com:19302' : ''),
            __GAME_VERSION__: JSON.stringify(version + ' (' + revision + ')')
        },
        optimizeDeps: { entries: ['index.html', 'tools/track-inspect.html', 'tools/multiplayer/index.html'] },
        server: {
            fs: viteFiles,
            host: '127.0.0.1',
            port: 5173,
            strictPort: true,
            allowedHosts: [host].filter(Boolean)
        },
        build: { copyPublicDir: false },
        plugins: [markup, resources, startup, phoneRelay]
    }
})
