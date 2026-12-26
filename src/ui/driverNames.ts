import { MathUtils, Vector3, type Camera } from 'three'
import type { OpponentPose } from '../multiplayer/types'
import type { DriverProfile } from '../profile'
import type { GroupDisplay } from '../multiplayer/groupTypes'

function createLabel() {
    const element = document.createElement('span')
    return {
        element, x: 0, y: 0, depth: 0, scale: 1,
        size: { width: 0, height: 0 },
        get width() { return this.size.width * this.scale },
        get height() { return this.size.height * this.scale }
    }
}

type Label = ReturnType<typeof createLabel>

function separate(a: Label, b: Label, width: number) {
    if (a.element.hidden || b.element.hidden || Math.abs(a.y - b.y) >= Math.max(a.height, b.height) + 2) return
    const gap = 4
    if (Math.abs(a.x - b.x) >= (a.width + b.width) / 2 + gap) return

    const left = a.x <= b.x + gap ? a : b
    const right = left === a ? b : a
    const center = Math.max(left.width + gap / 2, Math.min(width - right.width - gap / 2, (a.x + b.x) / 2))
    left.x = center - (left.width + gap) / 2
    right.x = center + (right.width + gap) / 2
}

export function createDriverNames() {
    const layer = document.getElementById('driver-names')!
    const labels: Label[] = []
    const visible: Label[] = []
    const point = new Vector3()
    const eye = new Vector3()
    const size = { width: 0, height: 0 }
    const observer = new ResizeObserver(entries => {
        for (const entry of entries) {
            const target = entry.target === layer ? size : labels.find(label => label.element === entry.target)?.size
            if (!target) continue
            target.width = entry.borderBoxSize[0].inlineSize
            target.height = entry.borderBoxSize[0].blockSize
        }
    })
    observer.observe(layer)

    return function update(camera: Camera,
        poses: (OpponentPose | undefined)[],
        profiles: (DriverProfile | undefined)[],
        group?: GroupDisplay) {

        while (labels.length > poses.length) {
            const { element } = labels.pop()!
            observer.unobserve(element)
            element.remove()
        }
        if (!size.width) return
        eye.setFromMatrixPosition(camera.matrixWorld)
        visible.length = 0
        for (let i = 0; i < poses.length; i++) {
            const pose = poses[i]
            const name = profiles[i]?.nickname
            if (!labels[i]) {
                const label = createLabel()
                labels.push(label)
                layer.append(label.element)
                observer.observe(label.element)
            }
            const label = labels[i].element
            if (!pose || !name || pose.alpha <= 0) {
                label.hidden = true
                continue
            }

            point.set(pose.x, pose.y + 1.25, pose.z)
            const distance = eye.distanceTo(point)
            if (distance >= 85) {
                label.hidden = true
                continue
            }
            point.project(camera)
            if (Math.abs(point.z) > 1 || Math.abs(point.x) > 1 || Math.abs(point.y) > 1) {
                label.hidden = true
                continue
            }
            const text = group ? '№' + (group.opponents[i].slot + 1) + ' ' + name : name
            if (label.textContent !== text) label.textContent = text
            label.hidden = false
            const item = labels[i]
            item.scale = 1 - .38 * MathUtils.smoothstep(distance, 12, 70)
            label.style.opacity = String(1 - MathUtils.smoothstep(distance, 55, 85))
            item.x = Math.max(item.width / 2, Math.min(size.width - item.width / 2, (1 + point.x) * size.width / 2))
            item.y = (1 - point.y) * size.height / 2
            item.depth = point.z
            visible.push(item)
        }

        if (visible.length === 2) separate(visible[0], visible[1], size.width)
        if (visible.length > 2) visible.sort((a, b) => a.depth - b.depth)
        for (let i = 0; i < visible.length; i++) {
            const label = visible[i]
            let covered = false
            for (let j = 0; j < i; j++) {
                const other = visible[j]
                if (other.element.style.visibility === 'hidden') continue
                if (Math.abs(label.x - other.x) < (label.width + other.width) / 2 + 3 &&
                    Math.abs(label.y - other.y) < Math.max(label.height, other.height) + 2) {
                    covered = true
                    break
                }
            }
            label.element.style.visibility = covered ? 'hidden' : ''
            if (covered) continue
            label.element.style.transform = `translate3d(${label.x}px,${label.y}px,0) scale(${label.scale})`
        }
    }
}
