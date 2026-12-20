import { stepsPerSecond } from '../simulation/clock'

const element = (id: string) => document.getElementById(id)!
const rates = [.1, .2, .5, .8, 1, 2, 4, 8, 16]

function playbackTime(steps: number) {
    const tenths = Math.floor(steps * 10 / stepsPerSecond)
    const seconds = Math.floor(tenths / 10) % 60
    return Math.floor(tenths / 600) + ':' + String(seconds).padStart(2, '0') + '.' + tenths % 10
}

export function createPlayback(togglePause: () => void, setRate: (rate: number) => void) {
    const playback = element('playback')
    const playToggle = element('play-toggle')
    const playLine = playback.querySelector('i')!
    const slower = document.querySelector<HTMLButtonElement>('#play-slower')!
    const faster = document.querySelector<HTMLButtonElement>('#play-faster')!
    const value = element('play-value')
    let rateIndex = rates.indexOf(1)

    playToggle.onclick = togglePause
    slower.onclick = () => changeRate(rates[rateIndex - 1])
    element('play-normal').onclick = () => changeRate(1)
    faster.onclick = () => changeRate(rates[rateIndex + 1])

    function displayRate(rate: number) {
        rateIndex = rates.indexOf(rate)
        slower.disabled = rateIndex === 0
        faster.disabled = rateIndex === rates.length - 1
        value.textContent = rate.toLocaleString('ru-RU') + '×'
    }

    function changeRate(rate: number) {
        setRate(rate)
        displayRate(rate)
    }

    function show(replay: boolean, duration: number, rate: number) {
        playback.hidden = !replay
        if (!replay) return
        element('play-duration').textContent = playbackTime(duration)
        displayRate(rate)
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
