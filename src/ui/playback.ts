import { stepsPerSecond } from '../simulation/clock'

const element = (id: string) => document.getElementById(id)!
const rates = [
    ...Array.from({ length: 19 }, (_, i) => (i + 2) / 20),
    ...Array.from({ length: 15 }, (_, i) => i + 2)
]

function playbackTime(steps: number) {
    const tenths = Math.floor(steps * 10 / stepsPerSecond)
    const seconds = Math.floor(tenths / 10) % 60
    return Math.floor(tenths / 600) + ':' + String(seconds).padStart(2, '0') + '.' + tenths % 10
}

export function createPlayback(togglePause: () => void, setRate: (rate: number) => void) {
    const playback = element('playback')
    const playToggle = element('play-toggle')
    const playLine = playback.querySelector('i')!
    const slider = document.querySelector<HTMLInputElement>('#play-rate')!
    const value = element('play-value')
    playToggle.onclick = togglePause
    slider.max = String(rates.length - 1)
    slider.oninput = () => changeRate(rates[slider.valueAsNumber])
    element('play-normal').onclick = () => changeRate(1)

    function displayRate(rate: number) {
        slider.valueAsNumber = rates.indexOf(rate)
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
