import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { randomBytes } from 'crypto'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const dataDir = join(root, 'data')

const port = () => {
    const value = Number(process.env.PORT || 8020)
    return Number.isInteger(value) && value > 0 ? value : 8020
}

const mongoUri = () => process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/monitoring_wagw'

const publicUrl = () => String(process.env.PUBLIC_URL || `http://127.0.0.1:${port()}`).replace(/\/$/, '')

const datagoApiKey = () => String(process.env.DATAGO_API_KEY || process.env.datago_api_key || '').trim()

const datagoModel = () => String(process.env.DATAGO_MODEL || process.env.model || 'deepseek/deepseek-v4-flash-0731').trim() || 'deepseek/deepseek-v4-flash-0731'

const datagoBaseUrl = () => String(process.env.DATAGO_BASE_URL || 'https://api.datago.id/v1').replace(/\/$/, '')

const adminUsername = () => String(process.env.ADMIN_USERNAME || 'admin').trim() || 'admin'

const adminPassword = () => String(process.env.ADMIN_PASSWORD || '')

const privateAllowlist = () => {
    const raw = process.env.MONITORING_PRIVATE_ALLOWLIST
    if (raw == null) {
        return ['127.0.0.1/32', '::1', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16']
    }
    return raw.split(',').map((item) => item.trim()).filter(Boolean)
}

const secretKey = () => {
    mkdirSync(dataDir, { recursive: true })
    const file = join(dataDir, 'secret.key')

    if (!existsSync(file)) {
        writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o600 })
    }

    const key = Buffer.from(readFileSync(file, 'utf8').trim(), 'hex')

    if (key.length !== 32) {
        throw new Error('data/secret.key harus berisi 32 byte hex.')
    }

    return key
}

export {
    root,
    dataDir,
    port,
    mongoUri,
    publicUrl,
    datagoApiKey,
    datagoModel,
    datagoBaseUrl,
    adminUsername,
    adminPassword,
    privateAllowlist,
    secretKey,
}
