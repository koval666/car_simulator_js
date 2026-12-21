export const PROBE_TIMEOUT_MS = 45000
export const PROBE_CONCURRENCY = 3

export async function runStunProbes(urls, { signal, onStart, onResult }) {
    const queue = [null, ...urls]

    async function runNextProbes() {
        while (queue.length && !signal.aborted) {
            const url = queue.shift()
            onStart(url)
            const result = await gatherCandidates(url, signal)
            onResult(result)
        }
    }

    await Promise.all(Array.from({ length: PROBE_CONCURRENCY }, runNextProbes))
}

function gatherCandidates(url, signal) {
    const start = performance.now()
    const elapsed = () => Math.round(performance.now() - start)
    const host = { count: 0, families: [], protocols: [] }
    const srflx = { count: 0, families: [], protocols: [] }
    const errorCodes = new Set()
    let firstSrflxMs

    return new Promise(resolve => {
        let pc
        let timer
        let finished = false

        function finish(status) {
            if (finished) return
            finished = true
            const elapsedMs = elapsed()
            clearTimeout(timer)
            signal.removeEventListener('abort', cancel)
            if (pc) {
                pc.onicecandidate = null
                pc.onicecandidateerror = null
                pc.onicegatheringstatechange = null
                pc.close()
            }
            resolve({
                url, status, elapsedMs, host, srflx,
                firstSrflxMs: firstSrflxMs ?? null,
                errorCodes: [...errorCodes]
            })
        }

        function cancel() {
            finish('cancelled')
        }

        if (signal.aborted) return cancel()
        if (typeof RTCPeerConnection !== 'function') return finish('unsupported')

        signal.addEventListener('abort', cancel)
        timer = setTimeout(() => finish('timeout'), PROBE_TIMEOUT_MS)

        try {
            const iceServers = url === null ? [] : [{ urls: url }]
            pc = new RTCPeerConnection({ iceServers })
            pc.onicecandidate = ({ candidate }) => {
                if (!candidate) return finish('complete')
                if (candidate.type === 'host') recordCandidate(host, candidate)
                if (candidate.type === 'srflx') {
                    firstSrflxMs ??= elapsed()
                    recordCandidate(srflx, candidate)
                }
            }
            pc.onicecandidateerror = ({ errorCode }) => {
                if (Number.isInteger(errorCode)) errorCodes.add(errorCode)
            }
            pc.onicegatheringstatechange = () => {
                if (pc.iceGatheringState === 'complete') finish('complete')
            }

            pc.createDataChannel('probe')
            pc.setLocalDescription().catch(() => finish('error'))
        } catch {
            finish('error')
        }
    })
}

function recordCandidate(summary, { address, protocol }) {
    summary.count++
    const family = addressFamily(address)
    if (family && !summary.families.includes(family)) summary.families.push(family)
    if ((protocol === 'udp' || protocol === 'tcp') && !summary.protocols.includes(protocol)) {
        summary.protocols.push(protocol)
    }
}

function addressFamily(address) {
    if (!address) return
    if (/\.local\.?$/i.test(address)) return 'mDNS'
    if (address.includes(':')) return 'IPv6'
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(address)) return 'IPv4'
}
