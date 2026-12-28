import type { WebGLRenderer } from 'three'
import type { Quality } from '../world/tracks/trackPackage'
import { bridge, type Configuration } from '../world/tracks/trackChoice'

type Progress = {
    report(received: number, total: number): void | Promise<void>
    showStage(step: 'surface' | 'scene' | 'ready', signal: AbortSignal): Promise<void>
}

export type Prepared = Awaited<ReturnType<typeof prepareTrack>>

async function prepareBridge(quality: Quality, signal: AbortSignal) {
    const [{ createBridgeTrack }, { TrackSurface }, { createBridgeScene }] = await Promise.all([
        import('../world/tracks/bridge'), import('../world/tracks/trackSurface'), import('../rendering/world/bridgeScene')
    ])
    signal.throwIfAborted()
    const { geometry, sections, start } = createBridgeTrack()
    const surface = new TrackSurface(geometry.surface, geometry.materials, geometry.walls, undefined, geometry.multiLevel)
    const view = createBridgeScene(sections, surface, quality)
    return { entry: bridge, start, geometry, view }
}

export async function prepareTrack(entry: Configuration,
    quality: Quality,
    renderer: WebGLRenderer,
    { report, showStage }: Progress,
    signal: AbortSignal) {
    if (entry === bridge) return prepareBridge(quality, signal)
    const url = new URL('tracks/' + entry.slug + '/manifest.json', document.baseURI)
    const [{ readTrack }, { TrackSurface }, { createTrackScene }] = await Promise.all([
        import('../world/tracks/trackPackage'), import('../world/tracks/trackSurface'), import('../rendering/world/trackScene')
    ])
    signal.throwIfAborted()
    const data = await readTrack(url, entry.id, report, signal, quality)
    signal.throwIfAborted()
    await showStage('surface', signal)
    const { materials, course, kerbs } = data.manifest
    const surface = new TrackSurface(data.surface, materials, data.walls, kerbs)
    await showStage('scene', signal)
    const view = await createTrackScene(data, surface, renderer, quality, signal, entry.cutawayHeight)
    try {
        await showStage('ready', signal)
    } catch (error) {
        view.dispose()
        throw error
    }
    const { id, physicsVersion, start, gridStart, pitStarts } = data.manifest
    const geometry = { surface: data.surface, walls: data.walls, materials, course, kerbs }
    return { entry, url, start: { id, physicsVersion, start, gridStart, pitStarts }, geometry, view, manifest: data.manifest }
}

export async function replaceScenery(current: Prepared,
    level: Quality,
    renderer: WebGLRenderer,
    { report, showStage }: Progress,
    signal: AbortSignal) {
    if (!('manifest' in current)) {
        current.view.quality = level
        return true
    }
    const [{ readScenery }, { decodeScenery }] = await Promise.all([import('../world/tracks/trackPackage'), import('../rendering/world/trackScene')])
    const bytes = await readScenery(current.url, current.manifest, level, report, signal)
    await showStage('scene', signal)
    const maps = await decodeScenery(bytes, renderer)
    try {
        await showStage('ready', signal)
    } catch (error) {
        maps.dispose()
        throw error
    }
    current.view.replaceScenery(maps, level)
    return true
}
