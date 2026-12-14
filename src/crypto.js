import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync, timingSafeEqual } from 'crypto'
import { secretKey } from './config.js'

const hashToken = (value) => createHash('sha256').update(String(value)).digest('hex')

const tokenEquals = (plain, hexHash) => {
    if (!plain || !hexHash || String(hexHash).length !== 64) {
        return false
    }

    const left = createHash('sha256').update(String(plain)).digest()
    const right = Buffer.from(String(hexHash), 'hex')

    return left.length === right.length && timingSafeEqual(left, right)
}

const hashPassword = (password) => {
    const salt = randomBytes(16).toString('hex')
    const hash = scryptSync(String(password), salt, 32).toString('hex')
    return `scrypt:${salt}:${hash}`
}

const verifyPassword = (password, stored) => {
    const [scheme, salt, hash] = String(stored || '').split(':')

    if (scheme !== 'scrypt' || !salt || !hash) {
        return false
    }

    const left = scryptSync(String(password), salt, 32)
    const right = Buffer.from(hash, 'hex')
    return left.length === right.length && timingSafeEqual(left, right)
}

const encrypt = (plain) => {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', secretKey(), iv)
    const data = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    return [iv, tag, data].map((item) => item.toString('base64url')).join('.')
}

const decrypt = (payload) => {
    const [iv, tag, data] = String(payload || '').split('.')

    if (!iv || !tag || !data) {
        throw new Error('Credential tersimpan tidak valid.')
    }

    const decipher = createDecipheriv('aes-256-gcm', secretKey(), Buffer.from(iv, 'base64url'))
    decipher.setAuthTag(Buffer.from(tag, 'base64url'))
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8')
}

const randomToken = () => randomBytes(32).toString('base64url')

export {
    hashToken,
    tokenEquals,
    hashPassword,
    verifyPassword,
    encrypt,
    decrypt,
    randomToken,
}
