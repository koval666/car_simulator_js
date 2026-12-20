import { once } from 'node:events'
import { createServer } from 'vite'
import { startLocalRelay } from './relay.js'

const relay = startLocalRelay()
await once(relay, 'listening')
try {
    const vite = await createServer({
        configFile: false,
        publicDir: false,
        cacheDir: 'node_modules/.vite-multiplayer',
        optimizeDeps: { entries: ['tools/multiplayer/index.html'] },
        server: { host: '127.0.0.1', port: 5178, strictPort: true }
    })
    await vite.listen()
    console.log('Стенд мультиплеера · http://127.0.0.1:5178/tools/multiplayer/')
} catch (error) {
    relay.close()
    throw error
}
