import { allowsVehicle } from '../../world/tracks/access'
import { activePromo, defaultKartTrack, isKart, selectedVehicle } from '../../vehicle/catalog'
import { readText, trySaveText } from '../../storage/preferences'
import { bridge, findConfiguration, tracks, type Position } from '../../world/tracks/trackChoice'
import { LapRecord, lapTime } from '../../timing/lapRecord'
import type { Choice } from '../../app/trackLoader'

type Preview = { physicsVersion: string, path: string, viewBox: string, x: number, z: number, scale: number }
const previews: Record<string, Preview> = JSON.parse(document.getElementById('track-previews')!.textContent!)
const preference = 'yaGonka.track'
const qualityPreference = 'yaGonka.quality'
const installed = tracks.map(track => ({
    ...track, configurations: track.configurations.filter(item => previews[item.slug])
}))
function availableLayouts() {
    return installed.map(track => ({
        ...track, configurations: track.configurations.filter(item => allowsVehicle(item.slug, selectedVehicle.id))
    })).filter(track => track.configurations.length)
}

function availableConfigurations() {
    return [bridge, ...availableLayouts().flatMap(track => track.configurations)]
}

const requestedTrack = activePromo?.track ?? new URLSearchParams(location.search).get('track')
const initialRoomTrack = requestedTrack && availableConfigurations().some(entry => entry.slug === requestedTrack)
    ? requestedTrack : undefined

export function trackForVehicle(position: Position, vehicleId: string) {
    if (isKart(vehicleId) && previews[defaultKartTrack]) return defaultKartTrack
    if (position === 'parking' || !allowsVehicle(position.slug, vehicleId)) return 'parking'
    return position.slug
}

export function trackPosition(slug: string): Position {
    if (slug === 'parking') return 'parking'
    if (slug === bridge.slug) return bridge
    const entry = findConfiguration(slug)
    if (!entry || !previews[slug]) throw new Error('Трасса недоступна в этой сборке')
    return entry
}

function appendOptions(select: HTMLSelectElement, entries: ReturnType<typeof availableConfigurations>) {
    select.add(new Option('Парковка', 'parking'))
    for (const entry of entries) select.add(new Option(entry.title, entry.slug))
}

export function addTrackFilterOptions(select: HTMLSelectElement) {
    appendOptions(select, [bridge, ...installed.flatMap(track => track.configurations)])
    if (initialRoomTrack) select.value = initialRoomTrack
}

export function addTrackOptions(select: HTMLSelectElement, preferred = initialRoomTrack ?? 'kazan') {
    const configurations = availableConfigurations()
    select.replaceChildren()
    appendOptions(select, configurations)
    if (preferred && configurations.some(entry => entry.slug === preferred)) select.value = preferred
}

export function locationName(position: Position) {
    return position === 'parking' ? 'Парковка' : position.title
}

export function venueName(position: Position) {
    return position === 'parking' ? 'Парковка' : position.trackName
}

export function showPersonalRecords() {
    const dialog = document.querySelector<HTMLDialogElement>('#personal-records')!
    const list = dialog.querySelector('ul')!
    list.replaceChildren()
    for (const layout of availableLayouts()) {
        for (const track of layout.configurations) {
            const record = new LapRecord({ id: track.id, physicsVersion: previews[track.slug].physicsVersion })
            const row = document.createElement('li')
            const time = document.createElement('b')
            time.textContent = lapTime(record.time)
            row.append(track.title, time)
            list.append(row)
        }
    }
    dialog.showModal()
    dialog.scrollTop = 0
}

function displayRoute(map: SVGSVGElement, position: Position) {
    const preview = position === 'parking' ? undefined : previews[position.slug]
    map.classList.toggle('parking', position === 'parking')
    map.classList.toggle('bridge', position === bridge)
    if (position === bridge) {
        map.setAttribute('viewBox', '-110 -60 220 120')
        map.querySelector('path')!.setAttribute('d', 'M0 0C130 -130 130 130 0 0S-130 130 0 0Z')
        return
    }
    map.setAttribute('viewBox', preview?.viewBox ?? '0 0 160 160')
    map.querySelector('path')!.setAttribute('d', preview?.path ?? 'M20 20H140V140H20Z')
}

export function createRouteMap(position: Position) {
    const namespace = 'http://www.w3.org/2000/svg'
    const map = document.createElementNS(namespace, 'svg')
    map.append(document.createElementNS(namespace, 'path'))
    displayRoute(map, position)
    return map
}

function distanceLabel(position: Position) {
    return position === 'parking' ? '120 × 120 м' : position.length.toLocaleString('ru') + ' м'
}

export function displayTrackButton(position: Position) {
    const parking = position === 'parking'
    displayRoute(document.querySelector<SVGSVGElement>('#tracks svg')!, position)
    document.getElementById('venue-name')!.textContent = venueName(position)
    document.getElementById('configuration-name')!.textContent =
        (parking ? '' : position.name + ': ') + distanceLabel(position)
}

function initialQuality(): Choice['quality'] {
    const quality = readText(qualityPreference)
    if (quality === 'compact' || quality === 'high') return quality
    return matchMedia('(pointer: coarse)').matches ? 'compact' : 'high'
}

export function saveQuality(quality: Choice['quality']) {
    trySaveText(qualityPreference, quality)
}

export function initialChoice(): Choice {
    const slug = requestedTrack ?? readText(preference) ?? 'kazan'
    return {
        position: availableConfigurations().find(entry => entry.slug === slug) ?? 'parking',
        quality: initialQuality()
    }
}

export function savePosition(position: Position) {
    const url = new URL(location.href)
    const slug = position === 'parking' ? 'parking' : position.slug
    trySaveText(preference, slug)
    if (position !== 'parking') url.searchParams.set('track', slug)
    else url.searchParams.delete('track')
    url.searchParams.delete('start')
    url.searchParams.delete('promo')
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
    const layouts = availableLayouts()
    let selected = initial

    function display(position: Position) {
        const focus = variants.contains(document.activeElement) ? variants : list
        selected = position
        const parking = position === 'parking'
        const practice = parking || position === bridge
        list.replaceChildren(
            option('Парковка', parking, () => display('parking')),
            option(bridge.trackName, position === bridge, () => display(bridge))
        )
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
        variants.hidden = practice
        if (menu.open) focus.querySelector<HTMLButtonElement>('.active')?.focus()
        menu.querySelector('#route-name')!.textContent = venueName(position)
        menu.querySelector('#distance-label')!.textContent = parking ? 'Площадка' : position === bridge ? 'Длина' : 'Длина круга'
        menu.querySelector('#record-label')!.textContent = practice ? 'Режим' : 'Личный рекорд'
        const length = menu.querySelector('#distance')!
        const best = menu.querySelector('#best-time')!
        displayRoute(map, position)
        length.textContent = distanceLabel(position)
        if (practice) {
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
