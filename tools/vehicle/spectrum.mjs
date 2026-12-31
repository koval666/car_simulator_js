import { readFileSync } from 'node:fs'

const waveSize = 8192
const tau = 2 * Math.PI

function spectrum(real, power) {
    const size = real.length
    const half = power.length
    const imag = new Float64Array(size)
    for (let i = 1, j = 0; i < size; i++) {
        let bit = half
        while (j & bit) {
            j ^= bit
            bit >>= 1
        }
        j ^= bit
        if (i < j) [real[i], real[j]] = [real[j], real[i]]
    }
    for (let width = 1; width < size; width *= 2) {
        for (let k = 0; k < width; k++) {
            const c = Math.cos(Math.PI * k / width)
            const s = -Math.sin(Math.PI * k / width)
            for (let a = k; a < size; a += 2 * width) {
                const b = a + width
                const re = real[b] * c - imag[b] * s
                const im = real[b] * s + imag[b] * c
                real[b] = real[a] - re
                imag[b] = imag[a] - im
                real[a] += re
                imag[a] += im
            }
        }
    }
    for (let i = 0; i < half; i++) power[i] += real[i] ** 2 + imag[i] ** 2
}

function pcm16(file) {
    const wav = readFileSync(file)
    if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') return
    let rate, channels, data
    for (let offset = 12; offset + 8 <= wav.length;) {
        const kind = wav.toString('ascii', offset, offset + 4)
        const length = wav.readUInt32LE(offset + 4)
        offset += 8
        if (offset + length > wav.length) return
        if (kind === 'fmt ') {
            if (length < 16 || wav.readUInt16LE(offset) !== 1 || wav.readUInt16LE(offset + 14) !== 16) return
            channels = wav.readUInt16LE(offset + 2)
            rate = wav.readUInt32LE(offset + 4)
            if (![1, 2].includes(channels) || rate < 8000 || rate > 192000) return
        }
        if (kind === 'data') data = wav.subarray(offset, offset + length)
        offset += length + (length & 1)
    }
    if (data && channels && data.length >= waveSize * channels * 2) return { data, rate, channels }
}

export function measureWave(file) {
    const source = pcm16(file)
    if (source) return measurePcm16(source.data, source.rate, source.channels, waveSize)?.levels
}

export function measurePcm16(data, rate, channels, size) {
    if (![1, 2].includes(channels) || rate < 8000 || rate > 192000 || data.length < size * channels * 2) return
    if (!Number.isInteger(size) || size < 2 || (size & (size - 1))) throw new Error('Размер БПФ должен быть степенью двойки')

    const half = size / 2
    const window = Float64Array.from({ length: size }, (_, i) => .5 - .5 * Math.cos(tau * i / size))
    const frames = Math.floor(data.length / (2 * channels))
    const power = new Float64Array(half)
    const real = new Float64Array(size)
    const windows = Math.min(16, Math.floor(frames / size))
    for (let w = 0; w < windows; w++) {
        const start = Math.floor((frames - size) * (w + .5) / windows)
        for (let ch = 0; ch < channels; ch++) {
            for (let i = 0; i < size; i++) {
                real[i] = window[i] * data.readInt16LE(2 * ((start + i) * channels + ch)) / 32768
            }
            spectrum(real, power)
        }
    }
    const peaks = []
    let total = 0
    let mid = 0
    for (let i = 1; i < half; i++) {
        const frequency = rate * i / size
        if (frequency < 20) continue
        total += power[i]
        if (frequency >= 400 && frequency < 1000) mid += power[i]
        if (power[i] > power[i - 1] && power[i] >= power[i + 1]) peaks.push(i)
    }
    if (!(total > 0)) return
    peaks.sort((a, b) => power[b] - power[a])
    const peaksHz = peaks.slice(0, 6).map(i => {
        const delta = .5 * (power[i - 1] - power[i + 1]) / (power[i - 1] - 2 * power[i] + power[i + 1])
        return rate * (i + delta) / size
    })
    const scale = 2 / (size ** 2 * .375 * windows * channels)
    const levels = { peaksHz, seconds: frames / rate, rmsDb: 10 * Math.log10(total * scale), midDb: 10 * Math.log10(mid * scale) }
    return { levels, power }
}
