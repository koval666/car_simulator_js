import type { TrackPackage } from './trackPackage'
export type { TrackPackage } from './trackPackage'

const dialog = document.querySelector<HTMLDialogElement>('#track-loading')!
const stage = dialog.querySelector('h2')!
const details = dialog.querySelector('p')!
const bar = dialog.querySelector('progress')!
const retry = dialog.querySelector<HTMLButtonElement>('#track-retry')!
const megabytes = (bytes: number) => (bytes / 1e6).toFixed(2).replace('.', ',')
export type StartPosition = 'grid' | 'hairpin'
const query = new URLSearchParams(location.search)
export const tsukubaSelected = query.get('track') === 'tsukuba'
export const initialPosition: StartPosition = query.get('start') === 'hairpin' ? 'hairpin' : 'grid'

function showStage(title: string) {
    stage.textContent = title
    bar.removeAttribute('value')
    details.textContent = ''
    return new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
}

export function preparingScene() {
    return showStage('Готовим сцену')
}

export function setupTrackChoice(changeStart: (position: StartPosition) => void) {
    dialog.close()
    const choice = document.querySelector<HTMLElement>('#track-choice')!
    if (tsukubaSelected) choice.hidden = false
    const current = choice.querySelectorAll('a')[tsukubaSelected ? 1 : 0]
    current.classList.add('active')
    current.removeAttribute('href')
    if (!tsukubaSelected) return

    const positions = document.querySelector<HTMLElement>('#start-choice')!
    const grid = positions.querySelector<HTMLButtonElement>('#start-grid')!
    const hairpin = positions.querySelector<HTMLButtonElement>('#start-hairpin')!
    positions.hidden = false

    function display(position: StartPosition) {
        grid.disabled = position === 'grid'
        hairpin.disabled = position === 'hairpin'
    }

    function select(position: StartPosition) {
        const url = new URL(location.href)
        if (position === 'grid') url.searchParams.delete('start')
        else url.searchParams.set('start', position)
        history.replaceState(history.state, '', url)
        display(position)
        changeStart(position)
    }

    display(initialPosition)
    grid.onclick = () => select('grid')
    hairpin.onclick = () => select('hairpin')
}

function report(received: number, total: number) {
    stage.textContent = 'Скачиваем'
    bar.max = total
    bar.value = received
    details.textContent = megabytes(received) + ' из ' + megabytes(total) + ' МБ · ' + Math.floor(received / total * 100) + '%'
}

export async function loadTsukuba(): Promise<TrackPackage> {
    const url = new URL('tracks/tsukuba/manifest.json', document.baseURI)
    dialog.oncancel = event => event.preventDefault()
    dialog.showModal()
    while (true) {
        stage.textContent = 'Проверяем кеш'
        details.textContent = ''
        retry.hidden = true
        bar.hidden = false
        bar.removeAttribute('value')
        try {
            const { readTrack } = await import('./trackPackage')
            const track = await readTrack(url, report)
            await showStage('Готовим поверхность')
            return track
        } catch (error) {
            bar.hidden = true
            stage.textContent = 'Трасса не загружена'
            details.textContent = error instanceof Error && !(error instanceof TypeError)
                ? error.message
                : 'Проверьте подключение к стенду и повторите загрузку.'
            retry.hidden = false
            retry.focus()
            await new Promise<void>(resolve => { retry.onclick = () => resolve() })
        }
    }
}
