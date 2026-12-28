import catalog from './tracks.json'

export const tracks = catalog.map(track => ({
    id: track.id,
    name: track.name,
    configurations: track.configurations.map(configuration => ({
        ...configuration,
        trackId: track.id,
        trackName: track.name,
        title: track.name + ': ' + configuration.name
    }))
}))

export type Configuration = typeof tracks[number]['configurations'][number] & { cutawayHeight?: number }
export const bridge: Configuration = {
    id: 'bridge', slug: 'bridge', name: 'Мост', length: 610,
    trackId: 'bridge', trackName: 'Восьмёрка', title: 'Восьмёрка: Мост'
}
export type Position = 'parking' | Configuration

export function findConfiguration(slug: string) {
    for (const track of tracks) {
        const configuration = track.configurations.find(item => item.slug === slug)
        if (configuration) return configuration
    }
}

function createField(title: string) {
    const label = document.createElement('label')
    const select = document.createElement('select')
    label.append(title, select)
    return { label, select }
}

export function createTrackChoice() {
    const panel = document.createElement('div')
    panel.className = 'track-fields'
    const track = createField('Трасса')
    const configuration = createField('Конфигурация')
    for (const item of tracks) track.select.add(new Option(item.name, item.id))
    panel.append(track.label, configuration.label)

    function selectedTrack() {
        return tracks.find(item => item.id === track.select.value)
    }

    function updateConfigurations() {
        const selected = selectedTrack()
        configuration.label.hidden = !selected
        configuration.select.replaceChildren()
        if (!selected) return

        for (const item of selected.configurations) {
            configuration.select.add(new Option(item.name, item.slug))
        }
        configuration.select.disabled = selected.configurations.length === 1
    }

    function display(position: Configuration) {
        track.select.value = position.trackId
        updateConfigurations()
        configuration.select.value = position.slug
    }

    function read() {
        return selectedTrack()!.configurations[configuration.select.selectedIndex]
    }

    track.select.onchange = updateConfigurations
    updateConfigurations()
    return { panel, display, read }
}
