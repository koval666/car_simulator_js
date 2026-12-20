type Properties = Record<string, string | number>
type Tracker = { track(name?: string, data?: Properties): Promise<unknown> }
type GameEvent = 'game_start' | 'track_load_error' | 'model_load_error' | 'lap_completed'

function loadTracker() {
    return new Promise<Tracker | undefined>(resolve => {
        const script = document.createElement('script')
        script.async = true
        script.src = 'https://cloud.umami.is/script.js'
        Object.assign(script.dataset, {
            websiteId: '373540da-b820-46ac-b09c-0320a4718720',
            autoTrack: 'false',
            saltRotation: 'daily',
            excludeSearch: 'true',
            excludeHash: 'true',
            fetchCredentials: 'omit',
        })
        script.onload = () => resolve((window as Window & { umami?: Tracker }).umami)
        script.onerror = () => resolve(undefined)
        document.head.append(script)
    })
}

const tracker = location.origin === 'https://ya-gonka.teadev.ru' ? loadTracker() : undefined

async function send(name?: string, data?: Properties) {
    if (!tracker) return
    try {
        const client = await tracker
        if (!client) return
        await client.track(name, data)
        return true
    } catch {}
}

void send()

export function recordGameEvent(name: GameEvent, data: Properties) {
    void send(name, data)
}

const loadedTracks = new Set<string>()

export async function recordFirstTrackLoad(track: string) {
    if (!tracker || loadedTracks.has(track)) return
    loadedTracks.add(track)
    const key = 'yaGonka.trackLoaded.' + track
    try {
        if (sessionStorage.getItem(key)) return
    } catch {}

    if (await send('track_loaded', { track })) {
        try { sessionStorage.setItem(key, '1') } catch {}
    }
}

let seconds = 0
let frames = 0
const milestones = [60, 300, 900]

export function recordDrivingInterval(duration: number, frameCount: number) {
    if (!tracker || !milestones.length) return
    seconds += duration
    frames += frameCount
    if (seconds < milestones[0]) return
    const minutes = milestones.shift()! / 60
    void send('drive_' + minutes + '_min', { fps: Math.round(frames / seconds) })
}
