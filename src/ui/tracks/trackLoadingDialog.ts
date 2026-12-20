const dialog = document.querySelector<HTMLDialogElement>('#track-loading')!
const stage = dialog.querySelector('h2')!
const details = dialog.querySelector('p')!
const bar = dialog.querySelector('progress')!
const retry = dialog.querySelector<HTMLButtonElement>('#track-retry')!
const cancel = dialog.querySelector<HTMLButtonElement>('#track-cancel')!
const megabytes = (bytes: number) => (bytes / 1e6).toFixed(2).replace('.', ',')

function waitForPaint() {
    return new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
}

const titles = { surface: 'Готовим поверхность', scene: 'Готовим сцену', ready: 'Готово' }

async function showStage(step: keyof typeof titles, signal: AbortSignal) {
    signal.throwIfAborted()
    stage.textContent = titles[step]
    if (step === 'ready') bar.value = bar.max
    else bar.removeAttribute('value')
    details.textContent = ''
    await waitForPaint()
    signal.throwIfAborted()
}

function report(received: number, total: number) {
    if (!received) {
        stage.textContent = 'Нужно скачать ' + megabytes(total) + ' МБ'
        bar.max = total
        bar.value = 0
        return waitForPaint()
    }
    stage.textContent = 'Скачиваем'
    bar.max = total
    bar.value = received
    details.textContent = megabytes(received) + ' из ' + megabytes(total) + ' МБ · ' + Math.floor(received / total * 100) + '%'
}

export function openTrackLoading(title: string, abort: () => void) {
    dialog.querySelector('small')!.textContent = title.toUpperCase()
    cancel.onclick = abort
    dialog.oncancel = event => {
        event.preventDefault()
        abort()
    }
    dialog.showModal()
    return {
        report, showStage,
        begin() {
            stage.textContent = 'Проверяем кеш'
            details.textContent = ''
            retry.hidden = true
            bar.hidden = false
            bar.removeAttribute('value')
        },
        requestRetry(error: unknown) {
            bar.hidden = true
            stage.textContent = 'Трасса не загружена'
            details.textContent = error instanceof Error && !(error instanceof TypeError)
                ? error.message
                : 'Проверьте подключение к стенду и повторите загрузку.'
            retry.hidden = false
            retry.focus()
            return new Promise<void>(resolve => { retry.onclick = () => resolve() })
        },
        close() {
            retry.onclick = cancel.onclick = dialog.oncancel = null
            dialog.close()
        }
    }
}
