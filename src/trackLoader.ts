import type { WebGLRenderer } from 'three'
import type { Quality } from './trackPackage'

const selectors = document.querySelectorAll<HTMLSelectElement>('.track-quality select')
const trackUrl = new URL('tracks/tsukuba/manifest.json', document.baseURI)
let quality: Quality = new URLSearchParams(location.search).get('quality') === 'compact' ? 'compact' : 'high'
const choice = document.querySelector<HTMLElement>('#track-choice')!
const parking = document.querySelector<HTMLButtonElement>('#choose-parking')!
const tsukuba = document.querySelector<HTMLButtonElement>('#choose-tsukuba')!
const positions = document.querySelector<HTMLElement>('#start-choice')!
const grid = document.querySelector<HTMLButtonElement>('#start-grid')!
const hairpin = document.querySelector<HTMLButtonElement>('#start-hairpin')!
const tracks = document.querySelector<HTMLButtonElement>('#tracks')!
const menu = document.querySelector<HTMLDialogElement>('#track-menu')!
const options = menu.querySelectorAll<HTMLButtonElement>('button[data-track]')
const dialog = document.querySelector<HTMLDialogElement>('#track-loading')!
const stage = dialog.querySelector('h2')!
const details = dialog.querySelector('p')!
const bar = dialog.querySelector('progress')!
const retry = dialog.querySelector<HTMLButtonElement>('#track-retry')!
const cancel = dialog.querySelector<HTMLButtonElement>('#track-cancel')!
const megabytes = (bytes: number) => (bytes / 1e6).toFixed(2).replace('.', ',')

export type Position = 'parking' | 'grid' | 'hairpin'

export function initialPosition(): Position {
    const query = new URLSearchParams(location.search)
    if (choice.hidden || query.get('track') !== 'tsukuba') return 'parking'
    return query.get('start') === 'hairpin' ? 'hairpin' : 'grid'
}

export type Choice = Position | Quality

export function setupTrackChoice(select: (position?: Choice) => void) {
    for (const selector of selectors) selector.onchange = () => {
        const level = selector.value === 'compact' ? 'compact' : 'high'
        if (menu.open) menu.close(level)
        else select(level)
    }
    tracks.hidden = choice.hidden
    tracks.onclick = () => select()
    parking.onclick = () => select('parking')
    tsukuba.onclick = grid.onclick = () => select('grid')
    hairpin.onclick = () => select('hairpin')
    for (const option of options) option.onclick = () => menu.close(option.dataset.track)
    document.querySelector<HTMLButtonElement>('#close-tracks')!.onclick = () => menu.close()
}

export function requestPosition() {
    return new Promise<Choice | undefined>(resolve => {
        menu.returnValue = ''
        menu.onclose = () => {
            const position = menu.returnValue
            const valid = position === 'compact' || position === 'high' ||
                position === 'parking' || position === 'grid' || position === 'hairpin'
            resolve(valid ? position : undefined)
        }
        menu.showModal()
    })
}

export function displayTrack(position: Position, freeDrive: boolean) {
    parking.disabled = position === 'parking'
    tsukuba.disabled = position !== 'parking'
    positions.hidden = position === 'parking'
    grid.disabled = position === 'grid'
    hairpin.disabled = position === 'hairpin'
    for (const option of options) option.disabled = freeDrive && option.dataset.track === position

    for (const selector of selectors) selector.value = quality
    const url = new URL(location.href)
    if (quality === 'compact') url.searchParams.set('quality', quality)
    else url.searchParams.delete('quality')
    if (position === 'parking') url.searchParams.delete('track')
    else url.searchParams.set('track', 'tsukuba')
    if (position === 'hairpin') url.searchParams.set('start', 'hairpin')
    else url.searchParams.delete('start')
    if (url.href !== location.href) history.replaceState(history.state, '', url)
}

function waitForPaint() {
    return new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
}

async function showStage(title: string, signal: AbortSignal) {
    signal.throwIfAborted()
    stage.textContent = title
    if (title === 'Готово') bar.value = bar.max
    else bar.removeAttribute('value')
    details.textContent = ''
    await waitForPaint()
    signal.throwIfAborted()
}

function report(received: number, total: number) {
    if (!received) {
        stage.textContent = 'Нужно скачать ' + megabytes(total) + ' МБ'
        bar.max = total
        bar.value = 0
        return waitForPaint()
    }
    stage.textContent = 'Скачиваем'
    bar.max = total
    bar.value = received
    details.textContent = megabytes(received) + ' из ' + megabytes(total) + ' МБ · ' + Math.floor(received / total * 100) + '%'
}

async function prepareTsukuba(renderer: WebGLRenderer, signal: AbortSignal) {
    const [{ readTrack }, { TrackSurface }, { createTrackScene }] = await Promise.all([
        import('./trackPackage'), import('./trackSurface'), import('./trackScene')
    ])
    signal.throwIfAborted()
    const data = await readTrack(trackUrl, report, signal, quality)
    signal.throwIfAborted()
    await showStage('Готовим поверхность', signal)
    const surface = new TrackSurface(data.surface, data.manifest.materials, data.walls)
    await showStage('Готовим сцену', signal)
    const view = await createTrackScene(data, surface, renderer, quality, signal)
    try {
        await showStage('Готово', signal)
    } catch (error) {
        view.dispose()
        throw error
    }
    const { id, physicsVersion, start, gridStart } = data.manifest
    const starts = {
        grid: { id, physicsVersion, start: gridStart, fromGrid: true },
        hairpin: { id, physicsVersion, start, fromGrid: false },
    }
    const geometry = { surface: data.surface, walls: data.walls, materials: data.manifest.materials, course: data.manifest.course }
    return { starts, geometry, view, manifest: data.manifest }
}

async function loadTsukuba<T>(inDrive: boolean, prepare: (signal: AbortSignal) => Promise<T>) {
    const controller = new AbortController()
    const { signal } = controller
    const cancelled = new Promise<undefined>(resolve => {
        signal.onabort = () => resolve(undefined)
    })
    cancel.textContent = inDrive ? 'Отмена' : 'На парковку'
    cancel.onclick = () => controller.abort()
    dialog.oncancel = event => {
        event.preventDefault()
        controller.abort()
    }
    dialog.showModal()
    try {
        while (!signal.aborted) {
            stage.textContent = 'Проверяем кеш'
            details.textContent = ''
            retry.hidden = true
            bar.hidden = false
            bar.removeAttribute('value')
            try {
                return await Promise.race([prepare(signal), cancelled])
            } catch (error) {
                if (signal.aborted) return
                bar.hidden = true
                stage.textContent = 'Трасса не загружена'
                details.textContent = error instanceof Error && !(error instanceof TypeError)
                    ? error.message
                    : 'Проверьте подключение к стенду и повторите загрузку.'
                retry.hidden = false
                retry.focus()
                const retryRequested = new Promise<void>(resolve => { retry.onclick = () => resolve() })
                await Promise.race([retryRequested, cancelled])
            }
        }
    } finally {
        retry.onclick = cancel.onclick = dialog.oncancel = null
        dialog.close()
    }
}

type Prepared = Awaited<ReturnType<typeof prepareTsukuba>>

export async function changeQuality(level: Quality,
    renderer: WebGLRenderer,
    current?: Prepared) {
    if (current && current.view.quality !== level) {
        const changed = await loadTsukuba(true, async signal => {
            const [{ readScenery }, { decodeScenery }] = await Promise.all([import('./trackPackage'), import('./trackScene')])
            const bytes = await readScenery(trackUrl, current.manifest, level, report, signal)
            await showStage('Готовим сцену', signal)
            const maps = await decodeScenery(bytes, renderer)
            try {
                await showStage('Готово', signal)
            } catch (error) {
                maps.dispose()
                throw error
            }
            current.view.replaceScenery(maps, level)
            return true
        })
        if (!changed) return
    }
    quality = level
}

export async function prepareArea(position: Position,
    renderer: WebGLRenderer,
    inDrive: boolean,
    current?: Prepared) {
    if (position === 'parking') return { position, track: undefined }
    const prepared = current ?? await loadTsukuba(inDrive, signal => prepareTsukuba(renderer, signal))
    if (!prepared) return
    return { position, track: { ...prepared, start: prepared.starts[position] } }
}
