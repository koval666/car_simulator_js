import type { WebGLRenderer } from 'three'
import { recordGameEvent } from './analytics'
import type { Quality } from './trackPackage'
import { createTrackChoice, findConfiguration, type Configuration, type Position } from './trackChoice'

export type Choice = { position: Position, quality: Quality }

const query = new URLSearchParams(location.search)
const choice = document.querySelector<HTMLElement>('#track-choice')!
const tracks = document.querySelector<HTMLButtonElement>('#tracks')!
const menu = document.querySelector<HTMLDialogElement>('#track-menu')!
const apply = document.querySelector<HTMLButtonElement>('#apply-track')!
const warning = document.querySelector<HTMLElement>('#track-warning')!
const startChoice = createSelector(document.querySelector<HTMLElement>('#start-screen')!)
const menuChoice = createSelector(menu)
choice.append(startChoice.panel)
document.querySelector('#menu-track-choice')!.append(menuChoice.panel)

const slug = query.get('track')
export const initialChoice: Choice = {
    position: slug && !choice.hidden ? findConfiguration(slug) ?? 'parking' : 'parking',
    quality: query.get('quality') === 'compact' ? 'compact' : 'high'
}
let active = initialChoice

const dialog = document.querySelector<HTMLDialogElement>('#track-loading')!
const stage = dialog.querySelector('h2')!
const details = dialog.querySelector('p')!
const bar = dialog.querySelector('progress')!
const retry = dialog.querySelector<HTMLButtonElement>('#track-retry')!
const cancel = dialog.querySelector<HTMLButtonElement>('#track-cancel')!
const megabytes = (bytes: number) => (bytes / 1e6).toFixed(2).replace('.', ',')

function createSelector(container: HTMLElement) {
    const fields = createTrackChoice(true)
    const graphics = container.querySelector<HTMLSelectElement>('.track-quality select')!

    function display(selection: Choice) {
        fields.display(selection.position)
        graphics.value = selection.quality
    }

    function read(): Choice {
        return { position: fields.read(), quality: graphics.value === 'compact' ? 'compact' : 'high' }
    }

    return { panel: fields.panel, display, read }
}

export function setupTrackChoice(open: () => void) {
    tracks.hidden = choice.hidden
    tracks.onclick = open
    document.querySelector<HTMLButtonElement>('#close-tracks')!.onclick = () => menu.close()
    apply.onclick = () => menu.close('apply')
}

export function readStartChoice() {
    return startChoice.read()
}

export function requestTrackChoice() {
    function updateAction() {
        const selected = menuChoice.read()
        const restart = selected.position !== active.position
        warning.hidden = !restart
        apply.disabled = !restart && selected.quality === active.quality
        apply.textContent = restart ? 'Начать новый заезд' : 'Применить'
    }

    return new Promise<Choice | undefined>(resolve => {
        menuChoice.display(active)
        menu.onchange = updateAction
        updateAction()
        menu.returnValue = ''
        menu.onclose = () => resolve(menu.returnValue === 'apply' ? menuChoice.read() : undefined)
        menu.showModal()
    })
}

export function displayTrack(position: Position, quality: Quality) {
    active = { position, quality }
    startChoice.display(active)
    const url = new URL(location.href)
    if (quality === 'compact') url.searchParams.set('quality', quality)
    else url.searchParams.delete('quality')
    if (position !== 'parking') url.searchParams.set('track', position.slug)
    else url.searchParams.delete('track')
    url.searchParams.delete('start')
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

async function prepareTrack(entry: Configuration,
    quality: Quality,
    renderer: WebGLRenderer,
    signal: AbortSignal) {
    const url = new URL('tracks/' + entry.slug + '/manifest.json', document.baseURI)
    const [{ readTrack }, { TrackSurface }, { createTrackScene }] = await Promise.all([
        import('./trackPackage'), import('./trackSurface'), import('./trackScene')
    ])
    signal.throwIfAborted()
    const data = await readTrack(url, entry.id, report, signal, quality)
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
    const { id, physicsVersion, start } = data.manifest
    const geometry = { surface: data.surface, walls: data.walls, materials: data.manifest.materials, course: data.manifest.course }
    return { entry, url, start: { id, physicsVersion, start }, geometry, view, manifest: data.manifest }
}

async function loadTrack<T>(entry: Configuration,
    canReturn: boolean,
    prepare: (signal: AbortSignal) => Promise<T>) {
    dialog.querySelector('small')!.textContent = entry.title.toUpperCase()
    const controller = new AbortController()
    const { signal } = controller
    const cancelled = new Promise<undefined>(resolve => {
        signal.onabort = () => resolve(undefined)
    })
    cancel.textContent = canReturn ? 'Отмена' : 'На парковку'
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
                recordGameEvent('track_load_error', { track: entry.slug, stage: 'resources' })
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

type Prepared = Awaited<ReturnType<typeof prepareTrack>>

export async function changeQuality(level: Quality,
    renderer: WebGLRenderer,
    current?: Prepared) {
    if (current && current.view.quality !== level) {
        const changed = await loadTrack(current.entry, true, async signal => {
            const [{ readScenery }, { decodeScenery }] = await Promise.all([import('./trackPackage'), import('./trackScene')])
            const bytes = await readScenery(current.url, current.manifest, level, report, signal)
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
    return true
}

export async function prepareArea({ position, quality }: Choice,
    renderer: WebGLRenderer,
    canReturn: boolean,
    current?: Prepared) {
    if (position === 'parking') return { position, track: undefined, quality }
    const prepared = current?.entry === position && current.view.quality === quality ? current :
        await loadTrack(position, canReturn, signal => prepareTrack(position, quality, renderer, signal))
    if (!prepared) return
    return { position, track: prepared, quality }
}
