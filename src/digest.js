import { db } from './db.js'
import { getSettings } from './settings.js'
import { broadcastWhatsApp } from './wa.js'

let timer = null
let running = false

const jakarta = (date = new Date()) => {
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Jakarta',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: 'numeric',
        hourCycle: 'h23',
    }).formatToParts(date)
    const pick = (type) => parts.find((part) => part.type === type)?.value || ''
    return { day: `${pick('year')}-${pick('month')}-${pick('day')}`, hour: Number(pick('hour')) }
}

const summaryText = async (day) => {
    const servers = await db().collection('servers').find().sort({ name: 1 }).toArray()
    const alerts = await db().collection('alerts').find({ status: 'open' }).sort({ openedAt: -1 }).limit(15).toArray()
    const offline = servers.filter((server) => server.status === 'offline').map((server) => server.displayName || server.name)
    const dropped = []

    for (const server of servers) {
        for (const item of server.cache?.sessions || []) {
            if (item.status === 'disconnected') {
                dropped.push(`${item.instanceId} (${server.displayName || server.name})`)
            }
        }
    }

    return [
        `Ringkasan monitoring ${day}`,
        offline.length ? `Server offline: ${offline.join(', ')}` : 'Tidak ada server offline.',
        dropped.length ? `Sesi putus: ${dropped.slice(0, 20).join(', ')}` : 'Tidak ada sesi putus.',
        alerts.length ? `Alert terbuka: ${alerts.map((alert) => `${alert.serverName} ${alert.kind} ${alert.severity}`).join('; ')}` : 'Tidak ada alert terbuka.',
    ].join('\n')
}

const tick = async () => {
    if (running) {
        return
    }

    running = true

    try {
        await sendDigest()
    } finally {
        running = false
    }
}

const sendDigest = async () => {
    const settings = await getSettings()
    const notifications = settings.notifications || {}

    if (notifications.summaryEnabled === false || notifications.whatsapp === false) {
        return
    }

    const clock = jakarta()
    const hour = Number.isInteger(Number(notifications.summaryHour)) ? Number(notifications.summaryHour) : 7

    if (clock.hour !== hour || notifications.summarySentOn === clock.day) {
        return
    }

    const text = await summaryText(clock.day)
    const sent = await broadcastWhatsApp(text)

    if (!sent) {
        return
    }

    await db().collection('settings').updateOne(
        { _id: 'app', 'notifications.summarySentOn': { $ne: clock.day } },
        { $set: { 'notifications.summarySentOn': clock.day } },
    )
}

const startDigest = () => {
    clearInterval(timer)
    timer = setInterval(() => {
        tick().catch((error) => console.log('ringkasan gagal', error.message))
    }, 60000)
    timer.unref?.()
}

const stopDigest = () => {
    clearInterval(timer)
    timer = null
}

export { startDigest, stopDigest }
