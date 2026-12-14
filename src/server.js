import express from 'express'
import { join } from 'path'
import agents from './agents.js'
import admin from './admin.js'
import { root } from './config.js'

const createApp = () => {
    const app = express()
    app.disable('x-powered-by')

    if (process.env.TRUST_PROXY === '1') {
        app.set('trust proxy', 1)
    }

    app.use((req, res, next) => {
        res.setHeader('X-Content-Type-Options', 'nosniff')
        res.setHeader('X-Frame-Options', 'DENY')
        res.setHeader('Referrer-Policy', 'no-referrer')
        next()
    })
    app.use(express.json({ limit: '256kb' }))
    app.get('/health', (req, res) => res.json({ ok: true, service: 'monitoring-center' }))
    app.use('/api/agents/v1', agents)
    app.use('/api/admin', admin)
    app.use('/api', (req, res) => res.status(404).json({ message: 'Endpoint tidak ditemukan.' }))

    const publicDir = join(root, 'public')
    app.use(express.static(publicDir))
    app.use((req, res, next) => {
        if (req.method === 'GET' && !req.path.startsWith('/api')) {
            return res.sendFile(join(publicDir, 'index.html'))
        }

        next()
    })
    app.use((error, req, res, next) => {
        if (res.headersSent) {
            return next(error)
        }

        if (error.type === 'entity.parse.failed') {
            return res.status(400).json({ message: 'JSON tidak valid.' })
        }

        const status = error.status || 500

        if (status >= 500) {
            console.error(error)
        }

        res.status(status).json({ message: status >= 500 ? 'Kesalahan server.' : error.message })
    })

    return app
}

export { createApp }
