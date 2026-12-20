const element = (id: string) => document.getElementById(id)!

export function setupScreen() {
    const full = element('fullscreen')
    const homeFull = element('home-full')
    function updateScreen() {
        homeFull.title = full.title = document.fullscreenElement ? 'В окно' : 'На весь экран'
    }
    updateScreen()
    homeFull.hidden = full.hidden = !document.fullscreenEnabled
    document.addEventListener('fullscreenchange', updateScreen)
    homeFull.onclick = full.onclick = async () => {
        try {
            if (document.fullscreenElement) await document.exitFullscreen()
            else await document.documentElement.requestFullscreen()
        } catch {
            updateScreen()
            full.title = 'Браузер отклонил переключение экрана'
        }
    }
    const installGame = element('install-game')
    const appleMobile = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
        (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
    const standalone = matchMedia('(display-mode: standalone)').matches ||
        ('standalone' in navigator && navigator.standalone === true)
    if (appleMobile && !standalone) {
        installGame.hidden = false
        installGame.onclick = () => document.querySelector<HTMLDialogElement>('#install-guide')!.showModal()
    }
}
