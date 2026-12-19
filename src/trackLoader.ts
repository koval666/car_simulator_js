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

export function setupTrackChoice(select: (position?: Position) => void) {
    tracks.hidden = choice.hidden
    tracks.onclick = () => select()
    parking.onclick = () => select('parking')
    tsukuba.onclick = grid.onclick = () => select('grid')
    hairpin.onclick = () => select('hairpin')
    for (const option of options) option.onclick = () => menu.close(option.dataset.track)
    document.querySelector<HTMLButtonElement>('#close-tracks')!.onclick = () => menu.close()
}

export function requestPosition() {
    return new Promise<Position | undefined>(resolve => {
        menu.returnValue = ''
        menu.onclose = () => {
            const position = menu.returnValue
            resolve(position === 'parking' || position === 'grid' || position === 'hairpin' ? position : undefined)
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

    const url = new URL(location.href)
    if (position === 'parking') url.searchParams.delete('track')
    else url.searchParams.set('track', 'tsukuba')
    if (position === 'hairpin') url.searchParams.set('start', 'hairpin')
    else url.searchParams.delete('start')
    if (url.href !== location.href) history.replaceState(history.state, '', url)
}

async function showStage(title: string, signal: AbortSignal) {
    stage.textContent = title
    bar.removeAttribute('value')
    details.textContent = ''
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    signal.throwIfAborted()
}

function report(received: number, total: number) {
    stage.textContent = 'Скачиваем'
    bar.max = total
    bar.value = received
    details.textContent = megabytes(received) + ' из ' + megabytes(total) + ' МБ · ' + Math.floor(received / total * 100) + '%'
}

async function prepareTsukuba(signal: AbortSignal) {
    const url = new URL('tracks/tsukuba/manifest.json', document.baseURI)
    const [{ readTrack }, { TrackSurface }, { createTrackScene }] = await Promise.all([
        import('./trackPackage'), import('./trackSurface'), import('./trackScene')
    ])
    signal.throwIfAborted()
    const data = await readTrack(url, report, signal)
    signal.throwIfAborted()
    await showStage('Готовим поверхность', signal)
    const surface = new TrackSurface(data.surface, data.manifest.materials, data.walls)
    await showStage('Готовим сцену', signal)
    const view = await createTrackScene(data.scene, data.walls, surface)
    signal.throwIfAborted()
    const { id, physicsVersion, start, gridStart } = data.manifest
    const starts = {
        grid: { id, physicsVersion, start: gridStart, fromGrid: true },
        hairpin: { id, physicsVersion, start, fromGrid: false },
    }
    const geometry = { surface: data.surface, walls: data.walls, materials: data.manifest.materials, course: data.manifest.course }
    return { starts, geometry, view }
}

async function loadTsukuba(inDrive: boolean) {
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
                return await Promise.race([prepareTsukuba(signal), cancelled])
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

let prepared: Awaited<ReturnType<typeof prepareTsukuba>> | undefined

export async function prepareArea(position: Position, inDrive: boolean) {
    if (position === 'parking') return { position, track: undefined }
    prepared ??= await loadTsukuba(inDrive)
    if (!prepared) return
    const { starts, geometry, view } = prepared
    return { position, track: { start: starts[position], geometry, view } }
}
