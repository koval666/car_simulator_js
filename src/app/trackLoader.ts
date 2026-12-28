import { allowsVehicle } from '../world/tracks/access'
import { selectedVehicle } from '../vehicle/catalog'
import { openTrackLoading } from '../ui/tracks/trackLoadingDialog'
import { prepareTrack, replaceScenery, type Prepared } from './trackPreparation'
import type { WebGLRenderer } from 'three'
import { recordGameEvent } from './analytics'
import type { Quality } from '../world/tracks/trackPackage'
import type { Configuration, Position } from '../world/tracks/trackChoice'

export type Choice = { position: Position, quality: Quality }

async function loadTrack<T>(entry: Configuration,
    prepare: (dialog: ReturnType<typeof openTrackLoading>, signal: AbortSignal) => Promise<T>) {
    const controller = new AbortController()
    const { signal } = controller
    const cancelled = new Promise<undefined>(resolve => {
        signal.onabort = () => resolve(undefined)
    })
    const dialog = openTrackLoading(entry.title, () => controller.abort())
    try {
        while (!signal.aborted) {
            dialog.begin()
            try {
                return await Promise.race([prepare(dialog, signal), cancelled])
            } catch (error) {
                if (signal.aborted) return
                recordGameEvent('track_load_error', { track: entry.slug, stage: 'resources' })
                await Promise.race([dialog.requestRetry(error), cancelled])
            }
        }
    } finally {
        dialog.close()
    }
}

export async function changeQuality(level: Quality,
    renderer: WebGLRenderer,
    current?: Prepared) {
    if (!current || current.view.quality === level) return true
    return loadTrack(current.entry, (dialog, signal) => replaceScenery(current, level, renderer, dialog, signal))
}

export async function prepareArea({ position, quality }: Choice,
    renderer: WebGLRenderer,
    current?: Prepared) {
    if (position === 'parking') return { position, track: undefined, quality }
    if (!allowsVehicle(position.slug, selectedVehicle.id)) throw new Error('Трасса недоступна для выбранной машины')
    const prepared = current?.entry === position && current.view.quality === quality ? current :
        await loadTrack(position, (dialog, signal) => prepareTrack(position, quality, renderer, dialog, signal))
    if (!prepared) return
    return { position, track: prepared, quality }
}
