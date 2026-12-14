import { decrypt } from './crypto.js'
import { assertSafeUrl, httpError } from './net.js'
import { getSettings } from './settings.js'

const callAgent = async (server, method, path, body) => {
    if (!path.startsWith('/') || path.includes('..') || path.includes('://')) {
        throw httpError(422, 'Path API tidak valid.')
    }

    const base = String(server.apiUrl || '').replace(/\/$/, '')
    let target

    try {
        target = new URL(`/api/monitoring/v1${path}`, `${base}/`)
    } catch {
        throw httpError(422, 'API URL server tidak valid.')
    }

    const settings = await getSettings()
    await assertSafeUrl(target, settings.privateAllowlist || [])

    let response

    try {
        response = await fetch(target, {
            method,
            redirect: 'manual',
            headers: {
                Authorization: `Bearer ${decrypt(server.managementTokenEnc)}`,
                Accept: 'application/json',
                ...(body ? { 'Content-Type': 'application/json' } : {}),
            },
            body: body ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(5000),
        })
    } catch {
        throw httpError(502, 'WAGW tidak dapat dihubungi.')
    }

    if (response.status === 0 || response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
        throw httpError(502, 'Redirect ditolak.')
    }

    const text = await response.text()

    if (text.length > 1_000_000) {
        throw httpError(502, 'Respons WAGW terlalu besar.')
    }

    let json = {}

    if (text) {
        try {
            json = JSON.parse(text)
        } catch {
            throw httpError(502, 'Respons WAGW bukan JSON.')
        }
    }

    if (!response.ok || json.ok === false) {
        const status = response.status === 401 ? 502 : (response.status >= 400 && response.status < 500 ? response.status : 502)
        const message = response.status === 401
            ? 'Credential management ditolak oleh WAGW.'
            : (json.error || json.message || `WAGW HTTP ${response.status}`)
        throw httpError(status, message)
    }

    return json.data
}

const postWebhook = async (url, payload) => {
    const settings = await getSettings()
    const target = await assertSafeUrl(url, settings.privateAllowlist || [])
    const response = await fetch(target, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(4000),
    })

    if (response.status === 0 || response.type === 'opaqueredirect' || response.status >= 300) {
        throw new Error(`Webhook HTTP ${response.status || 'redirect'}`)
    }
}

export { callAgent, postWebhook }
