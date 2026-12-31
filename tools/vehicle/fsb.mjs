const sampleRates = [4000, 8000, 11000, 11025, 16000, 22050, 24000, 32000, 44100, 48000, 96000]

function readName(names, index, count) {
    if (!names.length) return ''
    const start = names.readUInt32LE(index * 4)
    const end = names.indexOf(0, start)
    if (start < count * 4 || end < start) throw new Error('Некорректное имя FSB5 #' + index)
    return names.toString('utf8', start, end)
}

export function readBankSamples(fsb) {
    if (fsb.length < 60 || fsb.toString('ascii', 0, 4) !== 'FSB5') throw new Error('Нет заголовка FSB5')
    if (fsb.readUInt32LE(4) !== 1 || fsb.readUInt32LE(24) !== 2 || (fsb.readUInt32LE(32) & 1)) {
        throw new Error('Поддерживается FSB5 версии 1 с несжатым звуком PCM16 LE')
    }
    const count = fsb.readUInt32LE(8)
    const headersEnd = 60 + fsb.readUInt32LE(12)
    const dataStart = headersEnd + fsb.readUInt32LE(16)
    if (!count || headersEnd < 60 + count * 8 || dataStart + fsb.readUInt32LE(20) !== fsb.length) {
        throw new Error('Неверные размеры разделов FSB5')
    }
    const names = fsb.subarray(headersEnd, dataStart)
    const samples = []
    let position = 60
    let previousEnd = dataStart
    for (let index = 0; index < count; index++) {
        if (position + 8 > headersEnd) throw new Error('Нет заголовка FSB5 #' + index)
        const header = fsb.readBigUInt64LE(position)
        position += 8
        const frames = Number(header >> 34n)
        const offset = dataStart + 32 * Number((header >> 7n) & 0x7ffffffn)
        let channels = [1, 2, 6, 8][Number((header >> 5n) & 3n)]
        let sampleRate = sampleRates[Number((header >> 1n) & 15n)]
        let more = Number(header & 1n)
        while (more) {
            if (position + 4 > headersEnd) throw new Error('Нет метаданных FSB5 #' + index)
            const chunk = fsb.readUInt32LE(position)
            const type = chunk >>> 25
            const size = (chunk >>> 1) & 0xffffff
            position += 4
            if (position + size > headersEnd || (type === 1 && size !== 1) || (type === 2 && size !== 4)) {
                throw new Error('Неверный размер метаданных FSB5 #' + index)
            }
            if (type === 1) channels = fsb[position]
            if (type === 2) sampleRate = fsb.readUInt32LE(position)
            position += size
            more = chunk & 1
        }
        const end = offset + frames * channels * 2
        if (!frames || !channels || !sampleRate || offset < previousEnd || end > fsb.length) {
            throw new Error('Некорректная дорожка FSB5 #' + index)
        }
        const name = readName(names, index, count)
        samples.push({index, name, channels, sampleRate, pcm: fsb.subarray(offset, end)})
        previousEnd = end
    }
    if (position !== headersEnd) throw new Error('Неожиданный остаток заголовков FSB5')
    return samples
}
