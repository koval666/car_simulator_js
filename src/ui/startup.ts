async function unfoldLogo(logo: HTMLElement) {
    const text = logo.querySelector<HTMLElement>('.wordmark-text')!
    const { fontStyle, fontWeight, fontSize, fontFamily } = getComputedStyle(text)
    const font = `${fontStyle} ${fontWeight} ${fontSize} ${fontFamily}`
    const loaded = document.fonts.load(font, text.textContent!).then(faces => faces.length > 0, () => false)
    const timeout = new Promise<boolean>(resolve => setTimeout(() => resolve(false), 2000))

    if (!await Promise.race([loaded, timeout])) text.style.fontFamily = 'Arial, sans-serif'
    logo.classList.add('unfolded')
    await Promise.allSettled(text.getAnimations().map(animation => animation.finished))
}

function dockLogo(menu: HTMLDialogElement, logo: HTMLElement, duration: number) {
    const brand = menu.querySelector<HTMLElement>('.brand')!
    const target = brand.getBoundingClientRect()
    const height = logo.getBoundingClientRect().height
    const targetHeight = parseFloat(getComputedStyle(brand).paddingTop)
    const scale = targetHeight / height
    const top = target.top + (targetHeight - height) / 2
    const start = getComputedStyle(logo).transform
    const end = `translate3d(${target.left}px,${top}px,0) skewX(-13deg) scale(${1.35 * scale},${scale})`
    return logo.animate([
        { transform: start, offset: 0 },
        { transform: start, offset: .13, easing: 'ease' },
        { transform: end, offset: .72 },
        { transform: end, offset: 1 }
    ], { duration, fill: 'both' })
}

function captureSilhouette(canvas: HTMLCanvasElement) {
    const layer = document.createElement('canvas')
    const scale = Math.min(1, 1536 / Math.max(canvas.width, canvas.height))
    layer.width = Math.round(canvas.width * scale)
    layer.height = Math.round(canvas.height * scale)
    const context = layer.getContext('2d', { alpha: false })
    if (!context) return
    context.drawImage(canvas, 0, 0, layer.width, layer.height)
    layer.style.position = 'absolute'
    layer.style.inset = '0'
    return layer
}

export async function revealHome(menu: HTMLDialogElement,
    canvas: HTMLCanvasElement,
    loading: Promise<boolean>,
    draw: (light: 0 | 1) => boolean) {

    const duration = 700
    const nextFrame = () => new Promise<number>(resolve => requestAnimationFrame(resolve))
    let silhouette: HTMLCanvasElement | undefined
    let animation: Animation | undefined

    try {
        const logo = menu.querySelector<HTMLElement>('.wordmark')!
        const logoReady = unfoldLogo(logo)
        if (!await loading || !menu.open) return
        while (menu.open && !draw(0)) await nextFrame()
        if (!menu.open) return

        silhouette = captureSilhouette(canvas)
        if (silhouette) canvas.after(silhouette)
        while (menu.open && !draw(1)) await nextFrame()
        await logoReady
        await nextFrame()
        await nextFrame()
        if (!menu.open) return

        menu.style.setProperty('--intro', duration + 'ms')
        menu.classList.add('reveal')
        animation = dockLogo(menu, logo, duration)
        silhouette?.animate([
            { opacity: 1, offset: .36, easing: 'ease-in-out' },
            { opacity: 0, offset: .92 },
            { opacity: 0, offset: 1 }
        ], { duration, fill: 'both' })
        await animation.finished
    } finally {
        silhouette?.remove()
        animation?.cancel()
        menu.classList.remove('startup', 'reveal')
        menu.inert = false
        const action = menu.querySelector<HTMLButtonElement>('#start:not([hidden]), #model-retry:not([hidden])')
        if (menu.open) action?.focus({ preventScroll: true })
    }
}
