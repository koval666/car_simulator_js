import type { Session } from './session'
import { engineeringAvailable } from './engineering'

type Shortcuts = {
    toggleDiagnostics(): void
    toggleInterface(): void
    restoreInterface(): void
    closeReplayMenu(): void
    resume(): void
    openPauseMenu(): void
    togglePause(): void
    requestEngineStart(): void
    toggleCamera(): void
    reset(): void
    button(code: string, pressed?: boolean): void
    readonly diagnostics: boolean
    readonly touchEnabled: boolean
}

const element = (id: string) => document.getElementById(id)!

export function setupKeyboardShortcuts(session: Session, actions: Shortcuts) {
    const mainMenu = document.querySelector<HTMLDialogElement>('#start-screen')!
    const pauseMenu = element('pause-menu')
    const scene = document.querySelector('section')!
    const runs = element('runs')
    const { toggleDiagnostics, toggleInterface, restoreInterface, resume, openPauseMenu,
        togglePause, requestEngineStart, reset, button } = actions

    window.addEventListener('keydown', event => {
        if (event.code === 'F3' && !engineeringAvailable) return
        if (event.code === 'F3' && mainMenu.open && !document.querySelector('dialog[open]:not(#start-screen,#settings)')) {
            event.preventDefault()
            if (!event.repeat) toggleDiagnostics()
            return
        }
        if (document.querySelector('dialog[open]') || event.ctrlKey || event.altKey || event.metaKey || event.target === runs) return
        const code = event.code
        if (!pauseMenu.hidden && code === 'Space' && event.target instanceof HTMLButtonElement) return
        if (code === 'Space' || code.startsWith('Arrow') || code === 'Backspace') event.preventDefault()
        if (event.repeat) return
        const playbackControls = session.mode.kind === 'replay' && pauseMenu.hidden && !session.pending && !session.starting
        if (code === 'KeyH' && !actions.diagnostics && (playbackControls || !pauseMenu.hidden || scene.classList.contains('film'))) {
            return toggleInterface()
        }
        if (code === 'Escape' && scene.classList.contains('film') && element('force-stop').hidden) return restoreInterface()
        if (!pauseMenu.hidden && code === 'Escape' && element('force-stop').hidden) {
            if (session.mode.kind === 'replay') {
                actions.closeReplayMenu()
            } else if (!session.finished) resume()
            return
        }
        if (playbackControls) {
            if (code === 'Escape' && element('force-stop').hidden) return openPauseMenu()
            if (code === 'Space') return togglePause()
        }
        if (code === 'F3') {
            event.preventDefault()
            toggleDiagnostics()
        } else if (code === 'KeyP') togglePause()
        else if (code === 'KeyI') requestEngineStart()
        else if (code === 'KeyC') actions.toggleCamera()
        else if (code === 'Backspace') reset()
        else if (!actions.touchEnabled) button(code)
    })
    window.addEventListener('keyup', event => button(event.code, false))
}
