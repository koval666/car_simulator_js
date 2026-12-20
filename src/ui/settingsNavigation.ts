const element = (id: string) => document.getElementById(id)!

export function setupSettingsNavigation(settings: HTMLDialogElement,
    monitor: (active: boolean) => void,
    beforeOpen: () => void) {

    const compactSettings = matchMedia('(max-width: 700px), (max-height: 460px)')
    const categories = settings.querySelectorAll<HTMLButtonElement>('nav button')
    function showCategory(category?: HTMLButtonElement) {
        for (const button of categories) {
            button.classList.toggle('active', button === category)
            element(button.dataset.page!).hidden = button !== category
        }
        settings.classList.toggle('browsing', !category)
        monitor(category?.id === 'audio')
        settings.scrollTop = 0
    }

    for (const category of categories) {
        category.onclick = () => {
            showCategory(category)
            if (compactSettings.matches) element('settings-back').focus()
        }
    }
    function backFromSettings() {
        const active = settings.querySelector<HTMLButtonElement>('nav .active')
        if (compactSettings.matches && active) {
            showCategory()
            active.focus()
        } else settings.close()
    }
    compactSettings.onchange = () => {
        if (settings.open && !compactSettings.matches && settings.classList.contains('browsing')) showCategory(categories[0])
    }
    settings.oncancel = event => {
        event.preventDefault()
        backFromSettings()
    }
    settings.onclose = () => monitor(false)
    element('settings-back').onclick = backFromSettings
    element('pause-settings').onclick = element('home-settings').onclick = () => {
        beforeOpen()
        showCategory(compactSettings.matches ? undefined : categories[0])
        settings.showModal()
    }
}
