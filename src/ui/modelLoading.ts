import type { ModelProgress } from '../rendering/vehicle/gr86'

export type ModelPart = 'exterior' | 'interior'

export function startModelProgress(panel: HTMLElement, part: ModelPart): ModelProgress {
    const status = panel.querySelector('p')!
    const bar = panel.querySelector('progress')!
    const name = part === 'interior' ? 'салон' : 'автомобиль'
    const megabytes = (bytes: number) => (bytes / 1e6).toFixed(2).replace('.', ',')
    bar.hidden = false
    bar.removeAttribute('value')
    status.textContent = `Готовим ${name}…`

    return (received, total, repeated) => {
        if (total > 0 && received >= total) {
            status.textContent = `Готовим ${name}…`
            bar.removeAttribute('value')
            return
        }

        const action = repeated ? 'Повторно загружаем' : 'Загружаем'
        const amount = total
            ? `${megabytes(received)} из ${megabytes(total)} МБ · ${Math.floor(100 * received / total)}%`
            : `${megabytes(received)} МБ`
        status.textContent = received ? `${action} ${name}: ${amount}` : `${action} ${name}…`
        if (total) {
            bar.max = total
            bar.value = received
        } else bar.removeAttribute('value')
    }
}

export function createModelLoading() {
    const panel = document.querySelector<HTMLElement>('#model-loading')!
    const status = panel.querySelector('p')!
    const bar = panel.querySelector('progress')!
    const retry = panel.querySelector<HTMLButtonElement>('#model-retry')!
    const fallback = panel.querySelector<HTMLButtonElement>('#model-fallback')!

    function start(part: ModelPart): ModelProgress {
        retry.hidden = fallback.hidden = true
        panel.hidden = false
        return startModelProgress(panel, part)
    }

    function fail(part: ModelPart,
        reason: string,
        allowFallback: boolean,
        onRetry: () => void) {

        const name = part === 'interior' ? 'Салон не загружен.' : 'Автомобиль не загружен.'
        status.textContent = `${name} ${reason}`
        bar.hidden = true
        retry.onclick = onRetry
        retry.hidden = false
        fallback.hidden = !allowFallback
    }

    return { panel, start, fail, fallback }
}
