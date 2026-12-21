import { DistributionAgreement } from './distributionAgreement.js'
import { batchWords, stateBytes } from './distributionFeed.js'

const hz = 60
const leg = 6
const startup = 60
const blockTicks = 1024
const warmupBlocks = 8
const blocks = 40
const host = 0
const client = 15
const snapshot = new Float64Array(1 + stateBytes / Float64Array.BYTES_PER_ELEMENT)
const batch = new Float64Array(batchWords(2))

function createPair(index) {
    const to = 10 + index
    const agreement = new DistributionAgreement({ from: client, to, count: 16, host, enabled: true })
    const states = new Array(16)
    states[client] = new Float64Array([client, 1, 1, 0, 0, 0, 0, 0])
    states[to] = new Float64Array([to, 1, 1, 0, 10, 0, 0, 0])
    return { agreement, states, to }
}

function send(agreement, from, to, packet) {
    const payload = agreement.attach(from, to, packet)
    agreement.sent()
    return payload[payload.length - 1]
}

function hostTick({ agreement, states, to }, tick, incoming) {
    const nowMs = tick * 1000 / hz
    const source = tick - leg
    states[client][3] = states[to][3] = Math.floor(source * 500 / hz)
    if (source >= 0) {
        agreement.receive(client, host, source, incoming[source], nowMs)
        agreement.receive(to, host, source, incoming[source], nowMs)
    }
    agreement.updateHost(states, tick, nowMs)
    send(agreement, host, to, batch)
    return send(agreement, host, client, batch)
}

function clientTick({ agreement, states, to }, tick, incoming) {
    const nowMs = tick * 1000 / hz
    const source = tick - leg
    states[client][3] = Math.floor(tick * 500 / hz)
    states[to][3] = Math.floor((source - leg) * 500 / hz)
    if (source >= 0) agreement.receive(host, client, source, incoming[source], nowMs)
    agreement.updateEndpoint(agreement.first, states, tick, nowMs)
    return send(agreement, client, host, snapshot)
}

function recordExchange() {
    const server = createPair(0)
    const player = createPair(0)
    const upstream = new Float64Array(startup + blockTicks)
    const downstream = new Float64Array(upstream.length)
    for (let tick = 0; tick < upstream.length; tick++) {
        upstream[tick] = clientTick(player, tick, downstream)
        downstream[tick] = hostTick(server, tick, upstream)
    }
    return { upstream, downstream }
}

function measureBlock({ role, pairs }, trace) {
    const group = Array.from({ length: pairs }, (_, index) => createPair(index))
    const server = role === 'host'
    const advance = server ? hostTick : clientTick
    const incoming = server ? trace.upstream : trace.downstream
    for (let tick = 0; tick < startup; tick++) {
        for (const pair of group) advance(pair, tick, incoming)
    }
    for (const { agreement } of group) {
        if (server ? agreement.admittedTick < 0 : !agreement.first.admitted) {
            throw new Error('После прогрева нет допуска к контакту')
        }
    }
    const sentBytes = () => group.reduce((sum, pair) => sum + pair.agreement.traffic.statusBytes, 0)
    const before = sentBytes()
    const start = performance.now()
    for (let tick = startup; tick < startup + blockTicks; tick++) {
        for (const pair of group) advance(pair, tick, incoming)
    }
    const elapsedMs = performance.now() - start
    return { elapsedMs, statusBytes: sentBytes() - before }
}

function summarize({ role, pairs, samples }) {
    const durations = samples.map(sample => sample.elapsedMs).sort((a, b) => a - b)
    const statusBytes = samples.reduce((sum, sample) => sum + sample.statusBytes, 0)
    const ticks = blocks * blockTicks
    return {
        role, pairs, hz, blockTicks, warmupBlocks, blocks, ticks, statusBytes,
        bytesPerSecond: statusBytes * hz / ticks,
        medianUs: (durations[blocks / 2 - 1] + durations[blocks / 2]) * 500 / blockTicks,
        p95Us: durations[Math.ceil(blocks * 0.95) - 1] * 1000 / blockTicks,
        blockTimesMs: samples.map(sample => sample.elapsedMs)
    }
}

export async function measureAgreementCost(options) {
    const { signal, onProgress } = options ?? {}
    const trace = recordExchange()
    const cases = ['host', 'client'].flatMap(role => [1, 4].map(pairs => ({ role, pairs, samples: new Array() })))
    const rounds = warmupBlocks + blocks
    for (let round = 0; round < rounds; round++) {
        for (const item of cases) {
            signal?.throwIfAborted()
            const sample = measureBlock(item, trace)
            if (round >= warmupBlocks) item.samples.push(sample)
        }
        onProgress?.((round + 1) / rounds, round < warmupBlocks)
        await new Promise(resolve => setTimeout(resolve, 0))
    }
    signal?.throwIfAborted()
    return cases.map(summarize)
}
