type BrowserInfo = {
    platform: string
    brands: { brand: string, version: string }[]
    getHighEntropyValues(names: string[]): Promise<{
        platformVersion?: string
        fullVersionList?: { brand: string, version: string }[]
    }>
}

export function setupHidEnvironment(form: HTMLFormElement) {
    const windows = form.querySelector<HTMLInputElement>('[name="windows"]')!
    const chrome = form.querySelector<HTMLInputElement>('[name="chrome"]')!
    const browser = (navigator as Navigator & { userAgentData?: BrowserInfo }).userAgentData
    if (!browser) return

    const initialChrome = browser.brands.find(item => item.brand === 'Google Chrome')?.version ?? ''
    chrome.value = initialChrome
    let requested = false

    async function detectVersions() {
        if (!browser || requested) return
        requested = true
        try {
            const info = await browser.getHighEntropyValues(['platformVersion', 'fullVersionList'])
            const version = info.fullVersionList?.find(item => item.brand === 'Google Chrome')
            if (chrome.value === initialChrome && version) chrome.value = version.version

            if (windows.value || browser.platform !== 'Windows' || !info.platformVersion) return
            const major = Number(info.platformVersion.split('.')[0])
            if (major >= 13) windows.value = 'Windows 11 или новее'
            else if (major >= 1 && major <= 10) windows.value = 'Windows 10'
        } catch {
            return
        }
    }

    document.getElementById('hid-scan')!.addEventListener('click', detectVersions, { once: true })
    form.closest('details')!.addEventListener('toggle', detectVersions, { once: true })
}
