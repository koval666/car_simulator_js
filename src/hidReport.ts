const pidUsagePage = 0x0f

const itemFields = [
    'reportSize', 'reportCount', 'logicalMinimum', 'logicalMaximum', 'physicalMinimum', 'physicalMaximum',
    'isAbsolute', 'isArray', 'isBufferedBytes', 'isConstant', 'isLinear', 'isRange', 'isVolatile',
    'hasNull', 'hasPreferredState', 'wrap', 'unitSystem', 'unitExponent', 'unitFactorLengthExponent',
    'unitFactorMassExponent', 'unitFactorTimeExponent', 'unitFactorTemperatureExponent',
    'unitFactorCurrentExponent', 'unitFactorLuminousIntensityExponent',
] as const

type ReportItem = Partial<Record<typeof itemFields[number], number | string | boolean>> & {
    usages?: number[]
    usageMinimum?: number
    usageMaximum?: number
}

type Report = { reportId: number, items: ReportItem[] }

type Collection = {
    usagePage: number
    usage: number
    type: number
    inputReports: Report[]
    outputReports: Report[]
    featureReports: Report[]
    children: Collection[]
}

type HidDevice = {
    productName: string
    vendorId: number
    productId: number
    collections: Collection[]
}

type HidNavigator = Navigator & {
    hid: { requestDevice(options: { filters: [] }): Promise<HidDevice[]> }
}

function hexId(value: number) {
    return '0x' + value.toString(16).padStart(4, '0')
}

function isPidUsage(usage: number) {
    return usage >>> 16 === pidUsagePage
}

function describeInterface(device: HidDevice) {
    const outputIds = new Set<number>()
    const featureIds = new Set<number>()
    let hasPidUsage = false

    function describeItem(item: ReportItem) {
        const { usages, usageMinimum, usageMaximum } = item
        if (usages?.some(isPidUsage) ||
            (usageMinimum !== undefined && isPidUsage(usageMinimum)) ||
            (usageMaximum !== undefined && isPidUsage(usageMaximum))) {
            hasPidUsage = true
        }

        return {
            usages, usageMinimum, usageMaximum,
            ...Object.fromEntries(itemFields.map(key => [key, item[key]])),
        }
    }

    function describeReport(report: Report) {
        return { reportId: report.reportId, items: report.items.map(describeItem) }
    }

    function describeCollection(collection: Collection): Collection {
        const { usagePage, usage, type, inputReports, outputReports, featureReports, children } = collection
        if (usagePage === pidUsagePage) hasPidUsage = true
        for (const report of outputReports) outputIds.add(report.reportId)
        for (const report of featureReports) featureIds.add(report.reportId)

        return {
            usagePage, usage, type,
            inputReports: inputReports.map(describeReport),
            outputReports: outputReports.map(describeReport),
            featureReports: featureReports.map(describeReport),
            children: children.map(describeCollection),
        }
    }

    const collections = device.collections.map(describeCollection)
    return {
        productName: device.productName,
        vendorId: hexId(device.vendorId),
        productId: hexId(device.productId),
        outputReportCount: outputIds.size,
        featureReportCount: featureIds.size,
        hasPidUsage,
        collections,
    }
}

export async function requestHidReport(): Promise<{ summary: string, json: string } | undefined> {
    const { hid } = navigator as HidNavigator
    const devices = await hid.requestDevice({ filters: [] })
    if (!devices.length) return

    const interfaces = devices.map(describeInterface)
    const summary = interfaces.map((entry, index) =>
        `Интерфейс ${index + 1} · ${entry.productName} (VID ${entry.vendorId}, PID ${entry.productId}) · ` +
        `выходных отчётов — ${entry.outputReportCount}, Feature — ${entry.featureReportCount} · ` +
        `страница PID (0x0f) ${entry.hasPidUsage ? 'найдена' : 'не найдена'}`
    ).join('\n')

    return { summary, json: JSON.stringify({ interfaces }, null, 2) }
}
