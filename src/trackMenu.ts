import { tracks, findConfiguration, type Position } from './trackChoice'
import { LapRecord, lapTime } from './lapRecord'
import type { Choice } from './trackLoader'

type Preview = { physicsVersion: string, path: string, viewBox: string, x: number, z: number, scale: number }
const previews: Record<string, Preview> = JSON.parse(document.getElementById('track-previews')!.textContent!)
const preference = 'yaGonka.track'

export function locationName(position: Position) {
    return position === 'parking' ? 'Парковка' : position.title
}

export function initialChoice(): Choice {
    const query = new URLSearchParams(location.search)
    let slug = query.get('track')
    if (slug === null) {
        try { slug = localStorage.getItem(preference) } catch {}
    }
    return {
        position: slug && previews[slug] ? findConfiguration(slug) ?? 'parking' : 'parking',
        quality: query.get('quality') === 'compact' ? 'compact' : 'high'
    }
}

export function saveChoice({ position, quality }: Choice) {
    const url = new URL(location.href)
    const slug = position === 'parking' ? 'parking' : position.slug
    try { localStorage.setItem(preference, slug) } catch {}
    if (quality === 'compact') url.searchParams.set('quality', quality)
    else url.searchParams.delete('quality')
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
        const length = menu.querySelector('#distance')!
        const best = menu.querySelector('#best-time')!
        const path = map.querySelector('path')!
        const start = map.querySelector('circle')!
        map.classList.toggle('parking', parking)
        if (parking) {
            map.setAttribute('viewBox', '0 0 160 160')
            path.setAttribute('d', 'M20 20H140V140H20Z')
            length.textContent = '120 × 120 м'
            best.textContent = 'Свободная площадка'
            return
        }
        const { viewBox, path: route, x, z, scale, physicsVersion } = previews[position.slug]
        map.setAttribute('viewBox', viewBox)
        path.setAttribute('d', route)
        start.setAttribute('cx', String(x))
        start.setAttribute('cy', String(z))
        start.setAttribute('r', String(scale * 4))
        length.textContent = position.length.toLocaleString('ru') + ' м'
        const record = new LapRecord({ id: position.id, physicsVersion })
        best.textContent = (record.samples && !record.saved ? 'Вкладка' : 'Личный рекорд') +
            '  ·  ' + (record.time === undefined ? 'Нет времени' : lapTime(record.time))
    }

    return new Promise<Position | undefined>(resolve => {
        display(initial)
        menu.returnValue = ''
        menu.onclose = () => resolve(menu.returnValue === 'apply' ? selected : undefined)
        menu.showModal()
    })
}
