import type { WebGLRenderer } from 'three'
import type { Quality } from '../world/tracks/trackPackage'
import type { Configuration } from '../world/tracks/trackChoice'

type Progress = {
    report(received: number, total: number): void | Promise<void>
    showStage(step: 'surface' | 'scene' | 'ready', signal: AbortSignal): Promise<void>
}

export type Prepared = Awaited<ReturnType<typeof prepareTrack>>

export async function prepareTrack(entry: Configuration,
    quality: Quality,
    renderer: WebGLRenderer,
    { report, showStage }: Progress,
    signal: AbortSignal) {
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
    const view = await createTrackScene(data, surface, renderer, quality, signal)
    try {
        await showStage('ready', signal)
    } catch (error) {
        view.dispose()
        throw error
    }
    const { id, physicsVersion, start } = data.manifest
    const geometry = { surface: data.surface, walls: data.walls, materials, course, kerbs }
    return { entry, url, start: { id, physicsVersion, start }, geometry, view, manifest: data.manifest }
}

export async function replaceScenery(current: Prepared,
    level: Quality,
    renderer: WebGLRenderer,
    { report, showStage }: Progress,
    signal: AbortSignal) {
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
