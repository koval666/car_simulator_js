import { courseMap } from './src/timing/courseMap.ts'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { defineConfig, loadEnv } from 'vite'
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
for (const { id, slug, name, length } of configurations) {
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
    for (const { id, slug } of configurations) {
        const path = 'public/tracks/' + slug + '/manifest.json'
        if (!existsSync(path)) continue
        const manifest = JSON.parse(readFileSync(path, 'utf8'))
        if (manifest.id !== id) throw new Error('Неверный пакет для ' + slug)
        versions[slug] = { configuration: id, trackVersion: manifest.physicsVersion }
    }
    return versions
}

const car = 'cars/gr86/'

function gr86Package(build) {
    if (!build) return { directory: car, files: [] }

    const files = ['exterior.glb', 'interior.glb', 'distant.glb', 'far.glb'].map(name => ({
        name, source: readFileSync('public/' + car + name)
    }))
    const hash = createHash('sha256')
    for (const file of files) hash.update(file.source)
    const directory = car + hash.digest('hex').slice(0, 16) + '/'
    return { directory, files }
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
    const metadata = directory + 'view.json'
    if (!existsSync(metadata)) return null
    const { id, revision, eye, pitch } = JSON.parse(readFileSync(metadata, 'utf8'))
    if (id !== profile.id || revision !== profile.revision) {
        console.warn('Модель не соответствует профилю, повторите конвертацию ' + profile.id)
        return null
    }
    if (!Array.isArray(eye) || eye.length !== 3 || !eye.every(Number.isFinite) || !Number.isFinite(pitch)) {
        throw new Error('Некорректная камера водителя в ' + metadata)
    }
    for (const part of ['exterior', 'interior', 'distant', 'far']) {
        if (!existsSync(directory + part + '.glb')) throw new Error('Нет части модели ' + directory + part)
    }
    return { directory, eye, pitch }
}

function vehicleStands(development) {
    const file = 'references/vehicle-stands.json'
    if (!development || !existsSync(file)) return []
    const entries = JSON.parse(readFileSync(file, 'utf8'))
    const ports = new Set()
    if (!Array.isArray(entries)) throw new Error('Ожидается список стендов в ' + file)
    return entries.map(({ port, name }) => {
        if (!Number.isInteger(port) || port < 1 || port > 65535 || ports.has(port)
            || typeof name !== 'string' || !name.trim()) throw new Error('Проверьте порт и название в ' + file)
        ports.add(port)
        return { port, name: name.trim() }
    })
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
    const model = gr86Package(command === 'build')
    const revision = process.env.GITHUB_SHA?.slice(0, 12) ||
        (command === 'serve' ? 'dev' : 'local') + '-' + new Date().toISOString()
    const markup = {
        name: 'simulator-markup',
        transformIndexHtml: {
            order: 'pre',
            handler(html, context) {
                const page = html.replace(/^ +<template data-fragment="([a-zA-Z]+)"><\/template>/gm, (_, name) =>
                    readFileSync('src/ui/markup/' + name + '.html', 'utf8').trimEnd())
                // Chrome блокирует автофокус во вложенном документе другого порта.
                const embedded = context.originalUrl && new URL(context.originalUrl, 'http://localhost').searchParams.has('vehicleHost')
                return embedded ? page.replaceAll(' autofocus>', '>') : page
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
            for (const fileName of ['game.webmanifest', 'yagonka.png', 'licenses/SMP-Racing-KazanRing.txt',
                'licenses/SMP-Racing-MoscowRaceway.txt',
                'licenses/SMP-Racing-TogliattiRing.txt',
                'licenses/SMP-Racing-SochiAutodrom.txt']) {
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
            __VEHICLE_STANDS__: JSON.stringify(vehicleStands(command === 'serve' && !isPreview)),
            __VEHICLE_PROFILE__: JSON.stringify(vehicle),
            __VEHICLE_SOUND__: JSON.stringify(vehicle?.sound ?? null),
            __VEHICLE_HASH__: JSON.stringify(vehicleHash),
            'import.meta.env.VITE_LOCAL_VEHICLE': JSON.stringify(vehicle ? '1' : '0'),
            __LOCAL_CAR_MODEL__: JSON.stringify(localCarModel(vehicle)),
            __GR86_PATH__: JSON.stringify(model.directory),
            'import.meta.env.VITE_GAME_VERSION': JSON.stringify(version),
            'import.meta.env.VITE_ROOM_TRACKS': JSON.stringify(multiplayerTracks()),
            'import.meta.env.VITE_PHONE_RELAY': JSON.stringify(phoneRelay ? `wss://${host}${phoneRelayPath}` : ''),
            'import.meta.env.VITE_PHONE_STUN': JSON.stringify(phoneRelay ? 'stun:stun.l.google.com:19302' : ''),
            __GAME_VERSION__: JSON.stringify(version + ' (' + revision + ')')
        },
        optimizeDeps: { entries: ['index.html', 'tools/track-inspect.html', 'tools/multiplayer/index.html'] },
        server: {
            host: '127.0.0.1',
            port: 5173,
            strictPort: true,
            allowedHosts: [host].filter(Boolean)
        },
        build: { copyPublicDir: false },
        plugins: [markup, resources, phoneRelay]
    }
})
