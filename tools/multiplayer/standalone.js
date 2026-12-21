import { once } from 'node:events'
import { build, preview } from 'vite'
import { startLocalRelay } from './relay.js'

const host = '127.0.0.1'
const port = 5180
const relayPort = 47893
const origin = `http://${host}:${port}`
const config = {
    root: import.meta.dirname,
    configFile: false,
    envFile: false,
    publicDir: false,
    base: './',
    define: {
        'import.meta.env.VITE_MULTIPLAYER_STATIC': 'true',
        'import.meta.env.VITE_PHONE_RELAY': JSON.stringify(process.env.MULTIPLAYER_PHONE_RELAY || ''),
        'import.meta.env.VITE_PHONE_STUN': JSON.stringify(process.env.MULTIPLAYER_PHONE_STUN || ''),
        'import.meta.env.VITE_MULTIPLAYER_RELAY': JSON.stringify(`ws://${host}:${relayPort}`)
    },
    build: { outDir: '../../dist-multiplayer', emptyOutDir: false },
    preview: { host, port, strictPort: true, cors: false }
}

async function startPreview() {
    const relay = startLocalRelay({ host, port: relayPort, origin })
    await once(relay, 'listening')
    try {
        await preview(config)
        console.log(`Статический стенд · ${origin}/`)
    } catch (error) {
        relay.close()
        throw error
    }
}

if (process.argv[2] === 'preview') await startPreview()
else await build(config)
