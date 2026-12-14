import { db } from './db.js'

const getSettings = async () => {
    const doc = await db().collection('settings').findOne({ _id: 'app' })

    if (!doc) {
        throw new Error('Pengaturan belum siap.')
    }

    return doc
}

const pollOf = (settings) => {
    const poll = settings?.poll || {}
    const clamp = (value, min, max, fallback) => {
        const number = Number(value)
        return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.round(number))) : fallback
    }

    return {
        pm2: clamp(poll.pm2, 15, 3600, 30),
        summary: clamp(poll.summary, 20, 3600, 60),
        sessions: clamp(poll.sessions, 30, 7200, 120),
        storage: clamp(poll.storage, 60, 86400, 900),
        logs: clamp(poll.logs, 30, 7200, 120),
    }
}

export { getSettings, pollOf }
