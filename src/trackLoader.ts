import type { WebGLRenderer } from 'three'
import type { Quality } from './trackPackage'
import catalog from './tracks.json'

type Entry = typeof catalog[number]
type Position = 'parking' | { entry: Entry, start: 'grid' | 'hairpin' }
export type Choice = Position | Quality

const selectors = document.querySelectorAll<HTMLSelectElement>('.track-quality select')
let quality: Quality = new URLSearchParams(location.search).get('quality') === 'compact' ? 'compact' : 'high'
const choice = document.querySelector<HTMLElement>('#track-choice')!
const locationChoice = choice.querySelector('select')!
const positions = document.querySelector<HTMLElement>('#start-choice')!
const grid = document.querySelector<HTMLButtonElement>('#start-grid')!
const hairpin = document.querySelector<HTMLButtonElement>('#start-hairpin')!
const tracks = document.querySelector<HTMLButtonElement>('#tracks')!
const menu = document.querySelector<HTMLDialogElement>('#track-menu')!
const options = new Map<HTMLButtonElement, Position>()
const dialog = document.querySelector<HTMLDialogElement>('#track-loading')!
const stage = dialog.querySelector('h2')!
const details = dialog.querySelector('p')!
const bar = dialog.querySelector('progress')!
const retry = dialog.querySelector<HTMLButtonElement>('#track-retry')!
const cancel = dialog.querySelector<HTMLButtonElement>('#track-cancel')!
const megabytes = (bytes: number) => (bytes / 1e6).toFixed(2).replace('.', ',')

function positionFor(slug: string | null, start: string | null): Position {
    const entry = catalog.find(item => item.slug === slug)
    if (!entry) return 'parking'
    return { entry, start: start === 'hairpin' && entry.alternate ? 'hairpin' : 'grid' }
}

export function initialPosition(): Position {
    const query = new URLSearchParams(location.search)
    return choice.hidden ? 'parking' : positionFor(query.get('track'), query.get('start'))
}

function createMenuButton(name: string, label: string, position: Position) {
    const button = document.createElement('button')
    button.dataset.track = position === 'parking' ? position : position.entry.slug
    const title = document.createElement('strong')
    title.textContent = name
    const start = document.createElement('span')
    start.textContent = label
    button.append(title, start)
    options.set(button, position)
    return button
}

const list = menu.querySelector('.track-list')!
list.append(createMenuButton('Парковка', '120 × 120 м · Испытательные полосы', 'parking'))
for (const entry of catalog) {
    locationChoice.add(new Option(entry.name, entry.slug))
    list.append(createMenuButton(entry.name, 'Стартовая решётка', { entry, start: 'grid' }))
    if (entry.alternate) list.append(createMenuButton(entry.name, entry.alternate, { entry, start: 'hairpin' }))
}

export function setupTrackChoice(select: (position?: Choice) => void) {
    for (const selector of selectors) selector.onchange = () => {
        const level = selector.value === 'compact' ? 'compact' : 'high'
        if (menu.open) menu.close(level)
        else select(level)
    }
    tracks.hidden = choice.hidden
    tracks.onclick = () => select()
    locationChoice.onchange = grid.onclick = () => select(positionFor(locationChoice.value, 'grid'))
    hairpin.onclick = () => select(positionFor(locationChoice.value, 'hairpin'))
    document.querySelector<HTMLButtonElement>('#close-tracks')!.onclick = () => menu.close()
}

export function requestPosition() {
    return new Promise<Choice | undefined>(resolve => {
        let selection: Position | undefined
        for (const [button, position] of options) button.onclick = () => {
            selection = position
            menu.close()
        }
        menu.returnValue = ''
        menu.onclose = () => {
            const value = menu.returnValue
            resolve(value === 'high' || value === 'compact' ? value : selection)
        }
        menu.showModal()
    })
}

export function displayTrack(position: Position, freeDrive: boolean) {
    const track = position === 'parking' ? undefined : position
    locationChoice.value = track?.entry.slug ?? ''
    positions.hidden = !track?.entry.alternate
    grid.disabled = track?.start === 'grid'
    hairpin.disabled = track?.start === 'hairpin'
    hairpin.textContent = track?.entry.alternate ?? ''
    for (const [button, option] of options) {
        button.disabled = freeDrive && (option === 'parking' ? !track :
            option.entry === track?.entry && option.start === track.start)
    }

    for (const selector of selectors) selector.value = quality
    const url = new URL(location.href)
    if (quality === 'compact') url.searchParams.set('quality', quality)
    else url.searchParams.delete('quality')
    if (track) url.searchParams.set('track', track.entry.slug)
    else url.searchParams.delete('track')
    if (track?.start === 'hairpin') url.searchParams.set('start', 'hairpin')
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

async function prepareTrack(entry: Entry,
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
    const { id, physicsVersion, start, gridStart } = data.manifest
    const starts = {
        grid: { id, physicsVersion, start: gridStart, fromGrid: true },
        hairpin: { id, physicsVersion, start, fromGrid: false },
    }
    const geometry = { surface: data.surface, walls: data.walls, materials: data.manifest.materials, course: data.manifest.course }
    return { entry, url, starts, geometry, view, manifest: data.manifest }
}

async function loadTrack<T>(entry: Entry,
    canReturn: boolean,
    prepare: (signal: AbortSignal) => Promise<T>) {
    dialog.querySelector('small')!.textContent = entry.name.toUpperCase()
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
    quality = level
}

export async function prepareArea(position: Position,
    renderer: WebGLRenderer,
    inDrive: boolean,
    current?: Prepared) {
    if (position === 'parking') return { position, track: undefined }
    const { entry, start } = position
    const prepared = current?.entry === entry ? current :
        await loadTrack(entry, inDrive || !!current, signal => prepareTrack(entry, renderer, signal))
    if (!prepared) return
    return { position, track: { ...prepared, start: prepared.starts[start] } }
}
