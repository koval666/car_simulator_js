import { tracks, findConfiguration, type Position } from '../../world/tracks/trackChoice'
import { LapRecord, lapTime } from '../../timing/lapRecord'
import type { Choice } from '../../app/trackLoader'

type Preview = { physicsVersion: string, path: string, viewBox: string, x: number, z: number, scale: number }
const previews: Record<string, Preview> = JSON.parse(document.getElementById('track-previews')!.textContent!)
const preference = 'yaGonka.track'
const qualityPreference = 'yaGonka.quality'

export function locationName(position: Position) {
    return position === 'parking' ? 'Парковка' : position.title
}

function displayRoute(map: SVGSVGElement, position: Position) {
    const preview = position === 'parking' ? undefined : previews[position.slug]
    map.classList.toggle('parking', !preview)
    map.setAttribute('viewBox', preview?.viewBox ?? '0 0 160 160')
    map.querySelector('path')!.setAttribute('d', preview?.path ?? 'M20 20H140V140H20Z')
}

function distanceLabel(position: Position) {
    return position === 'parking' ? '120 × 120 м' : position.length.toLocaleString('ru') + ' м'
}

export function displayTrackButton(position: Position) {
    const parking = position === 'parking'
    displayRoute(document.querySelector<SVGSVGElement>('#tracks svg')!, position)
    document.getElementById('venue-name')!.textContent = parking ? 'Парковка' : position.trackName
    document.getElementById('configuration-name')!.textContent =
        (parking ? '' : position.name + ' · ') + distanceLabel(position)
}

function initialQuality(): Choice['quality'] {
    try {
        const quality = localStorage.getItem(qualityPreference)
        if (quality === 'compact' || quality === 'high') return quality
    } catch {}
    return matchMedia('(pointer: coarse)').matches ? 'compact' : 'high'
}

export function saveQuality(quality: Choice['quality']) {
    try { localStorage.setItem(qualityPreference, quality) } catch {}
}

export function initialChoice(): Choice {
    const query = new URLSearchParams(location.search)
    let slug = query.get('track')
    if (slug === null) {
        try { slug = localStorage.getItem(preference) } catch {}
    }
    return {
        position: slug && previews[slug] ? findConfiguration(slug) ?? 'parking' : 'parking',
        quality: initialQuality()
    }
}

export function savePosition(position: Position) {
    const url = new URL(location.href)
    const slug = position === 'parking' ? 'parking' : position.slug
    try { localStorage.setItem(preference, slug) } catch {}
    if (position !== 'parking') url.searchParams.set('track', slug)
    else url.searchParams.delete('track')
    url.searchParams.delete('start')
    if (url.href !== location.href) history.replaceState(history.state, '', url)
}

function option(name: string, active: boolean, select: () => void) {
    const button = document.createElement('button')
    button.textContent = name
    button.classList.toggle('active', active)
    button.onclick = select
    return button
}

export function requestTrackChoice(initial: Position) {
    const menu = document.querySelector<HTMLDialogElement>('#track-menu')!
    const list = menu.querySelector('#venues')!
    const variants = menu.querySelector<HTMLElement>('#variants')!
    const map = menu.querySelector('svg')!
    const layouts = tracks.map(track => ({
        ...track, configurations: track.configurations.filter(item => previews[item.slug])
    })).filter(track => track.configurations.length)
    let selected = initial

    function display(position: Position) {
        const focus = variants.contains(document.activeElement) ? variants : list
        selected = position
        const parking = position === 'parking'
        list.replaceChildren(option('Парковка', parking, () => display('parking')))
        variants.replaceChildren()
        for (const { name, id, configurations } of layouts) {
            const active = !parking && position.trackId === id
            list.append(option(name, active, () => display(active ? position : configurations[0])))
            if (!active) continue
            for (const item of configurations) {
                if (configurations.length === 1) variants.textContent = item.name
                else variants.append(option(item.name, item === position, () => display(item)))
            }
        }
        variants.hidden = parking
        if (menu.open) focus.querySelector<HTMLButtonElement>('.active')?.focus()
        menu.querySelector('#route-name')!.textContent = parking ? 'Парковка' : position.trackName
        menu.querySelector('#distance-label')!.textContent = parking ? 'Площадка' : 'Длина круга'
        menu.querySelector('#record-label')!.textContent = parking ? 'Режим' : 'Личный рекорд'
        const length = menu.querySelector('#distance')!
        const best = menu.querySelector('#best-time')!
        displayRoute(map, position)
        length.textContent = distanceLabel(position)
        if (parking) {
            best.textContent = 'Свободный заезд'
            return
        }
        const start = map.querySelector('circle')!
        const { x, z, scale, physicsVersion } = previews[position.slug]
        start.setAttribute('cx', String(x))
        start.setAttribute('cy', String(z))
        start.setAttribute('r', String(scale * 4))
        const record = new LapRecord({ id: position.id, physicsVersion })
        if (record.samples && !record.saved) menu.querySelector('#record-label')!.textContent = 'Рекорд вкладки'
        best.textContent = record.time === undefined ? 'Нет времени' : lapTime(record.time)
    }

    return new Promise<Position | undefined>(resolve => {
        display(initial)
        menu.returnValue = ''
        menu.onclose = () => resolve(menu.returnValue === 'apply' ? selected : undefined)
        menu.showModal()
    })
}
