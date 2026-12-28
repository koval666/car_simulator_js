import { modelFailureReason } from '../rendering/vehicle/gr86'
import { createModelLoading, type ModelPart } from '../ui/modelLoading'
import type { createStand } from '../rendering/scene'
import { recordGameEvent } from './analytics'

const element = (id: string) => document.getElementById(id)!

export function createCameraControls(stand: ReturnType<typeof createStand>,
    canvas: HTMLCanvasElement,
    cameras: HTMLDetailsElement,
    restoreInterface: () => void,
    allowStart: () => void,
    startFallback: () => void) {

    const modelLoading = createModelLoading()
    let model: 'full' | 'fallback' = 'full'
    const views = ['chase', 'driver', 'orbit', 'plan', 'side']
    document.addEventListener('pointerdown', event => {
        if (!cameras.contains(event.target as Node)) cameras.open = false
    })

    let waitingForInterior = false
    let loadingModel = false

    function cancelInteriorView() {
        if (!waitingForInterior) return
        waitingForInterior = false
        modelLoading.panel.hidden = true
    }

    function requestView(view: string) {
        if (view === 'driver' && stand.needsInterior()) {
            waitingForInterior = true
            if (loadingModel) modelLoading.panel.hidden = false
            else void loadModel('interior')
            return
        }

        cancelInteriorView()
        stand.setView(view)
        for (const id of views) element(id).classList.toggle('active', id === view)
    }

    async function loadModel(part: ModelPart, refresh = false) {
        if (loadingModel) return false
        loadingModel = true
        const report = modelLoading.start(part)
        try {
            if (part === 'exterior') await stand.loadExterior(report, refresh)
            else await stand.loadInterior(report, refresh)
        } catch (error) {
            recordGameEvent('model_load_error', { part })
            console.error('Не удалось загрузить модель автомобиля', part, error)
            if (part === 'interior' && !waitingForInterior) return false
            modelLoading.fail(part, modelFailureReason(error), part === 'exterior', () => loadModel(part, true))
            return false
        } finally {
            loadingModel = false
        }

        modelLoading.panel.hidden = true
        if (part === 'exterior') allowStart()
        else if (waitingForInterior) requestView('driver')
        return true
    }

    for (const id of views) element(id).onclick = () => {
        cameras.open = false
        requestView(id)
    }
    requestView('chase')
    let pressX = 0
    let pressY = 0
    canvas.onpointerdown = event => {
        pressX = event.clientX
        pressY = event.clientY
        for (const id of ['side','orbit']) element(id).classList.remove('active')
    }
    canvas.onclick = event => {
        if (Math.hypot(event.clientX - pressX, event.clientY - pressY) < 8) restoreInterface()
    }

    modelLoading.fallback.onclick = () => {
        stand.showFallback()
        model = 'fallback'
        modelLoading.panel.hidden = true
        allowStart()
        startFallback()
    }

    return {
        cancelInteriorView,
        panel: modelLoading.panel,
        get model() { return model },
        loadExterior: () => loadModel('exterior')
    }
}
