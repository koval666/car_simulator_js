import type { Axes } from '../simulation/simulationProtocol'

const axisThreshold = 0.05

export function setupRoomActivity(recordActivity: () => void) {
    let previous: Axes | undefined

    function press(event: Event) {
        if (event.isTrusted) recordActivity()
    }

    window.addEventListener('keydown', event => {
        if (!event.repeat) press(event)
    }, true)
    window.addEventListener('pointerdown', press, true)
    window.addEventListener('click', press, true)

    return function observeAxes(axes: Axes | undefined) {
        if (!axes || !previous) {
            previous = axes
            return
        }
        if (Math.abs(axes.steering - previous.steering) < axisThreshold
            && Math.abs(axes.throttle - previous.throttle) < axisThreshold
            && Math.abs(axes.brake - previous.brake) < axisThreshold
            && Math.abs(axes.clutch - previous.clutch) < axisThreshold
            && Math.abs(axes.handbrake - previous.handbrake) < axisThreshold) return

        previous = axes
        recordActivity()
    }
}
