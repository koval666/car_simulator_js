import { stepsPerSecond } from '../simulation/clock'

const element = (id: string) => document.getElementById(id)!

function playbackTime(steps: number) {
    const tenths = Math.floor(steps * 10 / stepsPerSecond)
    const seconds = Math.floor(tenths / 10) % 60
    return Math.floor(tenths / 600) + ':' + String(seconds).padStart(2, '0') + '.' + tenths % 10
}

export function createPlayback(togglePause: () => void) {
    const playback = element('playback')
    const playToggle = element('play-toggle')
    const playLine = playback.querySelector('i')!
    playToggle.onclick = togglePause

    function show(replay: boolean, duration: number) {
        playback.hidden = !replay
        if (replay) element('play-duration').textContent = playbackTime(duration)
    }

    function display(steps: number, duration: number, paused: boolean, finished: boolean) {
        const position = playbackTime(steps)
        const label = finished ? 'Ещё раз' : paused ? 'Продолжить · P' : 'Пауза · P'
        if (playToggle.title !== label) {
            playToggle.title = label
            playback.classList.toggle('stopped', paused)
            playback.querySelector('b')!.textContent = finished ? 'Конец повтора' : paused ? 'Пауза' : 'Повтор'
        }
        if (element('play-position').textContent !== position) element('play-position').textContent = position
        playLine.style.transform = `scaleX(${steps / duration})`
    }

    return { show, display }
}
