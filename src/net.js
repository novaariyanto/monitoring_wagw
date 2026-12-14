import { lookup } from 'dns/promises'

const ALWAYS_BLOCK = new Set(['169.254.169.254', '169.254.170.2', '0.0.0.0', '::'])
const BLOCKED_HOSTS = new Set(['metadata.google.internal', 'metadata.google.com'])

const ipv4ToInt = (ip) => {
    const parts = String(ip || '').split('.')

    if (parts.length !== 4) {
        return null
    }

    const nums = parts.map((part) => {
        if (!/^\d{1,3}$/.test(part) || (part.length > 1 && part.startsWith('0'))) {
            return NaN
        }

        return Number(part)
    })

    if (nums.some((num) => !Number.isInteger(num) || num < 0 || num > 255)) {
        return null
    }

    return (((nums[0] << 24) >>> 0) + (nums[1] << 16) + (nums[2] << 8) + nums[3]) >>> 0
}

const inCidr = (ip, cidr) => {
    const value = String(cidr || '').trim()

    if (!value.includes('/')) {
        return ip === value
    }

    const [base, bitsRaw] = value.split('/')
    const bits = Number(bitsRaw)
    const left = ipv4ToInt(ip)
    const right = ipv4ToInt(base)

    if (left == null || right == null || !Number.isInteger(bits) || bits < 0 || bits > 32) {
        return false
    }

    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0
    return (left & mask) === (right & mask)
}

const validCidr = (value) => {
    const item = String(value || '').trim()

    if (!item || item.includes('/')) {
        const [base, bits, extra] = item.split('/')

        if (!base || extra != null || !bits || !/^\d{1,2}$/.test(bits)) {
            return false
        }

        const size = Number(bits)
        return ipv4ToInt(base) != null && size >= 0 && size <= 32
    }

    if (item.includes(':')) {
        return /^[0-9a-f:]+$/i.test(item)
    }

    return ipv4ToInt(item) != null
}

const isPrivateV4 = (ip) => ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '0.0.0.0/8'].some((cidr) => inCidr(ip, cidr))

const isPrivateIp = (ip) => {
    const value = String(ip || '').toLowerCase().replace(/^::ffff:/, '')

    if (value.includes(':')) {
        return value === '::1' || value.startsWith('fc') || value.startsWith('fd') || value.startsWith('fe80')
    }

    return isPrivateV4(value)
}

const ipAllowed = (ip, allowlist) => {
    const value = String(ip || '').toLowerCase().replace(/^::ffff:/, '')

    if (ALWAYS_BLOCK.has(value)) {
        return false
    }

    if (!isPrivateIp(value)) {
        return true
    }

    return (allowlist || []).some((cidr) => value.includes(':') ? value === String(cidr).toLowerCase() : inCidr(value, cidr))
}

const clientIp = (req) => String(req.ip || req.socket?.remoteAddress || '').replace(/^::ffff:/, '')

const ipAllowedByList = (ip, allowlist) => {
    if (!allowlist?.length) {
        return true
    }

    const value = String(ip || '').replace(/^::ffff:/, '')
    return allowlist.some((cidr) => value.includes(':') ? value === cidr : inCidr(value, cidr))
}

const assertSafeUrl = async (target, allowlist) => {
    const url = target instanceof URL ? target : new URL(String(target))

    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        throw Object.assign(new Error('URL tidak diizinkan.'), { status: 422 })
    }

    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()

    if (BLOCKED_HOSTS.has(host) || /^\d+$/.test(host)) {
        throw Object.assign(new Error('Host tujuan diblokir.'), { status: 422 })
    }

    const literal = host.includes(':') || ipv4ToInt(host) != null
    const addresses = literal ? [host] : (await lookup(host, { all: true, verbatim: true }).catch(() => {
        throw Object.assign(new Error('Nama host tidak dapat diselesaikan.'), { status: 422 })
    })).map((item) => item.address)

    if (!addresses.length || addresses.some((address) => !ipAllowed(address, allowlist))) {
        throw Object.assign(new Error('Alamat tujuan tidak ada di allowlist jaringan.'), { status: 422 })
    }

    return url
}

const cleanString = (value, max) => String(value ?? '').trim().slice(0, max)

const httpError = (status, message) => Object.assign(new Error(message), { status })

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next)

const isUuid = (value) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ''))

const safeId = (value) => /^[\w.-]{1,64}$/.test(String(value || ''))

const readCookie = (req, name) => {
    for (const part of String(req.headers.cookie || '').split(';')) {
        const [key, ...rest] = part.trim().split('=')

        if (key === name) {
            return decodeURIComponent(rest.join('='))
        }
    }

    return ''
}

const setCookie = (res, name, value, maxAge) => {
    const secure = process.env.COOKIE_SECURE === '1' ? '; Secure' : ''
    res.setHeader('Set-Cookie', `${name}=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`)
}

const escapeRegex = (value) => String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export {
    validCidr,
    inCidr,
    clientIp,
    ipAllowedByList,
    assertSafeUrl,
    cleanString,
    httpError,
    wrap,
    isUuid,
    safeId,
    readCookie,
    setCookie,
    escapeRegex,
}
