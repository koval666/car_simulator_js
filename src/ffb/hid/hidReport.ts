import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'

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

export type HidDevice = EventTarget & {
    productName: string
    vendorId: number
    productId: number
    collections: Collection[]
    readonly opened: boolean
    open(): Promise<void>
    receiveFeatureReport(reportId: number): Promise<DataView>
    sendFeatureReport(reportId: 5, data: Uint8Array): Promise<void>
    sendReport(reportId: 1 | 5 | 10 | 11, data: Uint8Array): Promise<void>
    close(): Promise<void>
}

export type HidNavigator = Navigator & {
    hid?: EventTarget & { requestDevice(options: { filters: [] }): Promise<HidDevice[]> }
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

const simucubeCollections = '8cfdd8093257c942a7233dff78843c81dba7fcefe851d59d3b53cf6d9fac8d18'

function compareInterfaces(interfaces: ReturnType<typeof describeInterface>[]) {
    if (interfaces.length !== 1) return 'Выбрано несколько интерфейсов. Требуется один интерфейс базы.'

    const [entry] = interfaces
    if (entry.vendorId !== '0x16d0' || entry.productId !== '0x0d60') {
        return 'VID/PID не совпадают с Simucube 2 Pro (0x16d0 / 0x0d60).'
    }

    const data = new TextEncoder().encode(JSON.stringify(entry.collections))
    const digest = bytesToHex(sha256(data))
    if (digest !== simucubeCollections) return 'Структура отчётов WebHID отличается от образца Simucube 2 Pro.'
}

export async function requestHidReport(hid: NonNullable<HidNavigator['hid']>) {
    const devices = await hid.requestDevice({ filters: [] })
    if (!devices.length) return

    const interfaces = devices.map(describeInterface)
    const summary = interfaces.map((entry, index) =>
        `Интерфейс ${index + 1} · ${entry.productName} (VID ${entry.vendorId}, PID ${entry.productId}) · ` +
        `выходных отчётов — ${entry.outputReportCount}, Feature — ${entry.featureReportCount} · ` +
        `страница PID (0x0f) ${entry.hasPidUsage ? 'найдена' : 'не найдена'}`
    ).join('\n')

    const mismatch = compareInterfaces(interfaces)
    return {
        summary: summary + '\n' + (mismatch ?? 'VID/PID и структура всех отчётов совпали с образцом Simucube 2 Pro.'),
        json: JSON.stringify({ interfaces }, null, 2),
        matchedDevice: mismatch ? undefined : devices[0],
    }
}
