import type { ModelProgress } from '../rendering/vehicle/gr86'

export type ModelPart = 'exterior' | 'interior'

export function createModelLoading() {
    const panel = document.querySelector<HTMLElement>('#model-loading')!
    const status = panel.querySelector('p')!
    const bar = panel.querySelector('progress')!
    const retry = panel.querySelector<HTMLButtonElement>('#model-retry')!
    const fallback = panel.querySelector<HTMLButtonElement>('#model-fallback')!

    function start(part: ModelPart): ModelProgress {
        const name = part === 'interior' ? 'салон GR86' : 'GR86'
        retry.hidden = fallback.hidden = true
        bar.hidden = false
        panel.hidden = false

        return (received, total, repeated) => {
            if (total > 0 && received >= total) {
                status.textContent = `Готовим ${name}…`
                bar.removeAttribute('value')
                return
            }

            const action = repeated ? 'Повторно загружаем' : 'Загружаем'
            const size = (received / 1e6).toFixed(1).replace('.', ',')
            const amount = total ? Math.floor(100 * received / total) + '%' : size + ' МБ'
            status.textContent = received ? `${action} ${name} · ${amount}` : `${action} ${name}…`
            if (total) {
                bar.max = total
                bar.value = received
            } else bar.removeAttribute('value')
        }
    }

    function fail(part: ModelPart,
        reason: string,
        allowFallback: boolean,
        onRetry: () => void) {

        const name = part === 'interior' ? 'Салон GR86 не загружен.' : 'GR86 не загружена.'
        status.textContent = `${name} ${reason}`
        bar.hidden = true
        retry.onclick = onRetry
        retry.hidden = false
        fallback.hidden = !allowFallback
    }

    return { panel, start, fail, fallback }
}
