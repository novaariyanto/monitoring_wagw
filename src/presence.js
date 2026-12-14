const defaultThresholds = () => ({
    cpuWarn: 80,
    cpuCrit: 95,
    ramWarn: 85,
    ramCrit: 95,
    diskWarn: 85,
    diskCrit: 95,
    lagWarn: 100,
    lagCrit: 500,
})

const healthOf = (metrics, thresholds) => {
    const rules = thresholds || defaultThresholds()
    const checks = [
        [metrics?.cpu, rules.cpuWarn, rules.cpuCrit],
        [metrics?.ramPercent, rules.ramWarn, rules.ramCrit],
        [metrics?.diskPercent, rules.diskWarn, rules.diskCrit],
        [metrics?.eventLoopLagMs, rules.lagWarn, rules.lagCrit],
    ]
    let level = 'ok'

    for (const [value, warn, crit] of checks) {
        if (typeof value !== 'number') {
            continue
        }

        if (value >= crit) {
            return 'critical'
        }

        if (value >= warn) {
            level = 'warning'
        }
    }

    return level
}

const presence = (server, thresholdSec, now = Date.now()) => {
    if (server.revoked) {
        return { status: 'revoked', health: 'ok' }
    }

    if (server.monitoringEnabled === false) {
        return { status: 'disabled', health: 'ok' }
    }

    const at = server.lastHeartbeatAt ? new Date(server.lastHeartbeatAt).getTime() : 0

    if (!at || now - at >= thresholdSec * 1000) {
        return { status: 'offline', health: 'ok' }
    }

    return { status: 'online', health: healthOf(server.metrics, server.thresholds) }
}

const normalizeThresholds = (input, current = defaultThresholds()) => {
    const next = { ...current }

    for (const key of Object.keys(defaultThresholds())) {
        if (input?.[key] == null || input[key] === '') {
            continue
        }

        const value = Number(input[key])

        if (!Number.isFinite(value) || value < 0) {
            throw Object.assign(new Error('Ambang alert tidak valid.'), { status: 422 })
        }

        next[key] = value
    }

    const pairs = [
        ['cpuWarn', 'cpuCrit'],
        ['ramWarn', 'ramCrit'],
        ['diskWarn', 'diskCrit'],
        ['lagWarn', 'lagCrit'],
    ]

    for (const [warn, crit] of pairs) {
        if (next[warn] >= next[crit]) {
            throw Object.assign(new Error('Ambang warning harus lebih kecil dari critical.'), { status: 422 })
        }
    }

    return next
}

export { defaultThresholds, healthOf, presence, normalizeThresholds }
