import { db } from './db.js'
import { getSettings } from './settings.js'
import { broadcastWhatsApp } from './wa.js'
import { postWebhook } from './wagw.js'

const serverLabel = (server) => server.displayName || server.name

const notify = async (alert, server) => {
    try {
        const settings = await getSettings()
        const notifications = settings.notifications || {}

        if (alert.kind === 'offline' && notifications.onOffline === false) {
            return
        }

        if (alert.kind !== 'offline' && alert.severity === 'warning' && notifications.onWarning === false) {
            return
        }

        if (alert.severity === 'critical' && notifications.onCritical === false) {
            return
        }

        const name = serverLabel(server)
        const text = `${alert.severity}: ${name} ${alert.kind}. ${alert.message}`

        if (notifications.webhookUrl) {
            await postWebhook(notifications.webhookUrl, {
                event: 'alert',
                serverId: server.serverId,
                serverName: name,
                kind: alert.kind,
                severity: alert.severity,
                message: alert.message,
                at: new Date().toISOString(),
            })
        }

        if (notifications.whatsapp !== false) {
            await broadcastWhatsApp(text)
        }
    } catch (error) {
        console.log('notifikasi gagal', error.message)
    }
}

const dropBuckets = new Map()

const packIds = (ids) => {
    const shown = []
    let used = 0

    for (const id of ids) {
        if (shown.length && used + String(id).length + 2 > 2500) {
            break
        }

        shown.push(id)
        used += String(id).length + 2
    }

    const hidden = ids.length - shown.length
    return `${shown.join(', ')}${hidden ? ` dan ${hidden} lainnya` : ''}`
}

const flushSessionDrops = async (key) => {
    const bucket = dropBuckets.get(key)

    if (!bucket) {
        return
    }

    dropBuckets.delete(key)
    clearTimeout(bucket.timer)

    try {
        const settings = await getSettings()

        if (settings.notifications?.whatsapp === false || settings.notifications?.onSession === false) {
            return
        }

        const groups = new Map()

        for (const item of bucket.items) {
            const change = `${item.from} ke ${item.to}`
            const ids = groups.get(change) || []
            ids.push(item.id)
            groups.set(change, ids)
        }

        const lines = []

        for (const [change, ids] of groups) {
            lines.push(ids.length === 1
                ? `Sesi ${ids[0]} di ${bucket.name} putus (${change}).`
                : `${ids.length} sesi di ${bucket.name} putus (${change}): ${packIds(ids)}.`)
        }

        await broadcastWhatsApp(lines.join('\n'))
    } catch (error) {
        console.log('notifikasi sesi gagal', error.message)
    }
}

const notifySessionDrop = async (server, instanceId, from, to) => {
    if (to !== 'disconnected' || !from || from === to) {
        return
    }

    const key = server.serverId || serverLabel(server)
    const bucket = dropBuckets.get(key) || { name: serverLabel(server), items: [], timer: null }
    bucket.items.push({ id: instanceId, from, to })
    clearTimeout(bucket.timer)
    bucket.timer = setTimeout(() => {
        flushSessionDrops(key).catch((error) => console.log('notifikasi sesi gagal', error.message))
    }, 10000)
    bucket.timer.unref?.()
    dropBuckets.set(key, bucket)
}

const openKind = async (server, kind, severity, message) => {
    const alerts = db().collection('alerts')
    const open = await alerts.findOne({ serverId: server.serverId, kind, status: 'open' })

    if (open) {
        if (open.severity !== severity || open.message !== message) {
            await alerts.updateOne({ _id: open._id }, { $set: { severity, message, updatedAt: new Date() } })

            if (severity === 'critical' && open.severity !== 'critical') {
                await notify({ ...open, severity, message }, server)
            }
        }

        return open
    }

    const alert = {
        serverId: server.serverId,
        serverName: server.displayName || server.name,
        kind,
        severity,
        message,
        status: 'open',
        openedAt: new Date(),
        updatedAt: new Date(),
        resolvedAt: null,
    }
    await alerts.insertOne(alert)
    await notify(alert, server)
    return alert
}

const resolveKind = async (serverId, kind, reason) => {
    await db().collection('alerts').updateMany(
        { serverId, kind, status: 'open' },
        { $set: { status: 'resolved', resolvedAt: new Date(), resolveReason: reason || '', updatedAt: new Date() } },
    )
}

const syncMetricAlerts = async (server, metrics) => {
    const rules = server.thresholds || {}
    const checks = [
        ['cpu', metrics.cpu, rules.cpuWarn, rules.cpuCrit, 'CPU'],
        ['ram', metrics.ramPercent, rules.ramWarn, rules.ramCrit, 'RAM'],
        ['disk', metrics.diskPercent, rules.diskWarn, rules.diskCrit, 'Disk'],
        ['lag', metrics.eventLoopLagMs, rules.lagWarn, rules.lagCrit, 'Event loop'],
    ]

    for (const [kind, value, warn, crit, label] of checks) {
        if (typeof value !== 'number' || typeof warn !== 'number' || typeof crit !== 'number' || value < warn) {
            await resolveKind(server.serverId, kind, 'nilai kembali normal')
            continue
        }

        const severity = value >= crit ? 'critical' : 'warning'
        const limit = severity === 'critical' ? crit : warn
        await openKind(server, kind, severity, `${label} ${Number(value.toFixed(1))} melewati ambang ${limit}`)
    }
}

export { notifySessionDrop, openKind, resolveKind, syncMetricAlerts }
