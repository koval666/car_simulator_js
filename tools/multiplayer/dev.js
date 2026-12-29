import { once } from 'node:events'
import { createServer } from 'vite'
import { viteFiles } from '../viteFiles.mjs'
import { startLocalRelay } from './relay.js'

function readPort(name, fallback) {
    const value = process.env[name] ?? String(fallback)
    if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) {
        throw new Error(`Неверный порт в ${name}`)
    }
    return Number(value)
}

const host = '127.0.0.1'
const port = readPort('MULTIPLAYER_HTTP_PORT', 5178)
const relayPort = readPort('MULTIPLAYER_WS_PORT', 47891)
if (port === relayPort) throw new Error('Для HTTP и WebSocket нужны разные порты')

const origin = new URL(`http://${host}:${port}`).origin
const relay = startLocalRelay({ host, port: relayPort, origin })
await once(relay, 'listening')
try {
    const vite = await createServer({
        configFile: false,
        publicDir: false,
        cacheDir: 'node_modules/.vite-multiplayer',
        optimizeDeps: { entries: ['tools/multiplayer/index.html'] },
        define: {
            'import.meta.env.VITE_MULTIPLAYER_STATIC': 'false',
            'import.meta.env.VITE_MULTIPLAYER_RELAY': JSON.stringify(`ws://${host}:${relayPort}`)
        },
        server: { host, port, strictPort: true, fs: viteFiles }
    })
    await vite.listen()
    console.log(`Стенд мультиплеера · ${origin}/tools/multiplayer/`)
} catch (error) {
    relay.close()
    throw error
}
