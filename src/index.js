import 'dotenv/config'
import { port } from './config.js'
import { connect, ensureIndexes } from './db.js'
import { startPoller, stopPoller } from './poller.js'
import { seed } from './seed.js'
import { createApp } from './server.js'
import { startDigest, stopDigest } from './digest.js'
import { startWhatsApp, stopWhatsApp } from './wa.js'

const boot = async () => {
    await connect()
    await ensureIndexes()
    const created = await seed()
    const app = createApp()
    const server = app.listen(port(), '0.0.0.0', () => {
        console.log(`WAGW Monitoring Center berjalan di http://127.0.0.1:${port()}`)
        console.log(`Admin: ${created.username}`)

        if (created.password) {
            console.log(`Password awal: ${created.password}`)
        }

        if (created.apiKey) {
            console.log(`API key registrasi: ${created.apiKey}`)
        }

        startWhatsApp().catch((error) => {
            console.error('WhatsApp bot gagal dimulai.')
            console.error(error.message || error)
        })
        startDigest()
    })

    server.on('error', (error) => {
        console.error(error.code === 'EADDRINUSE' ? `Port ${port()} sudah dipakai.` : error.message)
        process.exit(1)
    })
    startPoller()

    const shutdown = () => {
        stopPoller()
        stopDigest()
        stopWhatsApp().catch(() => {})
        server.close(() => process.exit(0))
    }

    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
}

boot().catch((error) => {
    console.error('Gagal menjalankan Monitoring Center.')
    console.error(error.message || error)
    process.exit(1)
})
