const NAV = [
    ['Ringkasan', [
        ['dashboard', 'Dashboard', 'dashboard.view'],
        ['live', 'Live Monitoring', 'dashboard.view'],
    ]],
    ['AI', [
        ['ai', 'AI Agent', 'dashboard.view'],
    ]],
    ['Server', [
        ['servers', 'All Servers', 'servers.view'],
        ['pm2', 'PM2 Processes', 'pm2.view'],
        ['resources', 'Server Resources', 'servers.view'],
    ]],
    ['WhatsApp', [
        ['sessions', 'All Sessions', 'sessions.view'],
        ['storage', 'Session Storage', 'sessions.view'],
        ['connections', 'Connection History', 'sessions.view'],
    ]],
    ['Monitoring', [
        ['history', 'Resource History', 'dashboard.view'],
        ['alerts', 'Alerts', 'alerts.view'],
        ['logs', 'Application Logs', 'logs.view'],
    ]],
    ['Administrasi', [
        ['actions', 'Remote Action History', 'actions.view'],
        ['registrations', 'Registration History', 'audit.view'],
        ['users', 'User Management', 'users.manage'],
        ['roles', 'Roles & Permissions', 'roles.manage'],
        ['notifications', 'Notification Settings', 'settings.manage'],
        ['integration', 'WAGW Integration', 'settings.manage'],
        ['settings', 'Application Settings', 'settings.manage'],
        ['audit', 'Audit Logs', 'audit.view'],
    ]],
]

const filters = { serverQ: '', serverStatus: '', sessionQ: '', sessionStatus: '', historyId: '', historyHours: '24', alertStatus: 'open', logServer: '' }
let me = null
let timer = 0
let showToken = 0

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]))
const can = (perm) => (me?.permissions || []).includes('*') || (me?.permissions || []).includes(perm)
const current = () => {
    const [name = 'dashboard', a = '', b = ''] = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean)
    return { name: decodeURIComponent(name), a: decodeURIComponent(a), b: decodeURIComponent(b) }
}
const labelOf = (id) => NAV.flatMap((group) => group[1]).find((item) => item[0] === id)?.[1] || 'Monitoring'
const permOf = (id) => NAV.flatMap((group) => group[1]).find((item) => item[0] === id)?.[2] || ''
const when = (value) => value ? new Date(value).toLocaleString('id-ID') : '—'
const ago = (value) => {
    if (!value) return 'belum ada'
    const seconds = Math.max(0, Math.round((Date.now() - new Date(value).getTime()) / 1000))
    if (seconds < 60) return `${seconds} dtk lalu`
    if (seconds < 3600) return `${Math.floor(seconds / 60)} mnt lalu`
    if (seconds < 86400) return `${Math.floor(seconds / 3600)} jam lalu`
    return `${Math.floor(seconds / 86400)} hari lalu`
}
const bytes = (value) => {
    const number = Number(value)
    if (!Number.isFinite(number)) return '—'
    const units = ['B', 'KB', 'MB', 'GB', 'TB']
    let size = number
    let index = 0
    while (size >= 1024 && index < units.length - 1) {
        size /= 1024
        index += 1
    }
    return `${size.toFixed(size >= 10 || index === 0 ? 0 : 1)} ${units[index]}`
}
const pct = (value) => (typeof value === 'number' ? `${value.toFixed(1)}%` : '—')
const rate = (value) => (typeof value === 'number' ? `${bytes(value)}/s` : '—')
const pill = (status) => {
    const tone = { online: 'ok', connected: 'ok', succeeded: 'ok', verified: 'ok', warning: 'warn', reconnecting: 'warn', running: 'warn', queued: 'warn', offline: 'bad', critical: 'bad', failed: 'bad', revoked: 'bad', disconnected: 'bad', logged_out: 'bad' }[status] || ''
    return `<span class="pill ${tone}">${esc(status || '—')}</span>`
}
const reach = (value) => value === false ? '<span class="pill bad">API unreachable</span>' : (value === true ? '<span class="pill ok">API ok</span>' : '<span class="pill">API belum dicek</span>')
const bar = (value) => {
    const number = Number(value)
    if (!Number.isFinite(number)) return '—'
    const tone = number >= 95 ? 'bad' : (number >= 80 ? 'warn' : '')
    return `<span class="bar ${tone}"><i style="width:${Math.max(0, Math.min(100, number))}%"></i></span> ${pct(number)}`
}
const table = (headers, rows) => `<div class="table-wrap"><table><thead><tr>${headers.map((item) => `<th>${item}</th>`).join('')}</tr></thead><tbody>${rows.length ? rows.join('') : `<tr><td class="muted" colspan="${headers.length}">Tidak ada data.</td></tr>`}</tbody></table></div>`

function toast(message) {
    const node = document.getElementById('toast')
    node.textContent = message
    node.classList.remove('hidden')
    clearTimeout(toast.timer)
    toast.timer = setTimeout(() => node.classList.add('hidden'), 3200)
}

function ask({ title, text, confirm = 'Ya', expect = '', danger = false }) {
    const modal = document.getElementById('modal')
    modal.classList.remove('hidden')
    modal.innerHTML = `<form class="modal-card"><h2>${esc(title)}</h2><p>${esc(text)}</p>${expect ? `<input name="expect" placeholder="${esc(expect)}" autocomplete="off">` : ''}<div class="row"><button type="button" class="ghost" data-cancel>Batal</button><button class="${danger ? 'danger' : ''}" type="submit">${esc(confirm)}</button></div></form>`
    return new Promise((resolve) => {
        const close = (value) => {
            modal.classList.add('hidden')
            modal.innerHTML = ''
            modal._close = null
            resolve(value)
        }
        modal._close = close
        modal.querySelector('[data-cancel]').onclick = () => close(null)
        modal.querySelector('form').onsubmit = (event) => {
            event.preventDefault()
            const value = modal.querySelector('input')?.value || confirm
            if (expect && value !== expect) {
                toast(`Ketik ${expect} untuk melanjutkan.`)
                return
            }
            close(value)
        }
    })
}

async function api(path, options = {}) {
    const response = await fetch(path, {
        method: options.method || 'GET',
        credentials: 'same-origin',
        headers: {
            Accept: 'application/json',
            'X-Requested-With': 'monitoring',
            ...(options.body ? { 'Content-Type': 'application/json' } : {}),
            ...(options.headers || {}),
        },
        body: options.body ? JSON.stringify(options.body) : undefined,
    })
    const text = await response.text()
    const data = text ? JSON.parse(text) : {}

    if (response.status === 401 && !path.endsWith('/login')) {
        showLogin()
        const error = new Error(data.message || 'Sesi berakhir')
        error.auth = true
        throw error
    }

    if (!response.ok) {
        throw new Error(data.message || 'Permintaan gagal')
    }

    return data
}

function chart(points, series) {
    const width = 640
    const height = 160
    const pad = 12
    const values = points.flatMap((point) => series.map((item) => point[item.key])).filter((value) => typeof value === 'number')
    if (!values.length) return '<p class="muted">Belum ada data.</p>'
    const min = Math.min(...values)
    const max = Math.max(...values)
    const span = max - min || 1
    const x = (index) => pad + (index * (width - pad * 2)) / Math.max(points.length - 1, 1)
    const y = (value) => height - pad - ((value - min) / span) * (height - pad * 2)
    const lines = series.map((item) => {
        let pen = false
        let path = ''
        points.forEach((point, index) => {
            if (typeof point[item.key] !== 'number') {
                pen = false
                return
            }
            path += `${pen ? 'L' : 'M'}${x(index).toFixed(1)},${y(point[item.key]).toFixed(1)}`
            pen = true
        })
        return `<path d="${path}" fill="none" stroke="${item.color}" stroke-width="2"></path>`
    }).join('')
    const legend = series.map((item) => `<span><i style="background:${item.color}"></i>${esc(item.label)}</span>`).join('')
    return `<div class="chart-box"><svg class="chart" viewBox="0 0 ${width} ${height}">${lines}</svg><div class="legend">${legend}</div></div>`
}

const cards = (items) => `<div class="cards">${items.map(([label, value]) => `<article class="card"><span>${esc(label)}</span><b>${esc(value)}</b></article>`).join('')}</div>`

function serverRows(servers, actions = false) {
    return servers.map((server) => `<tr>
        <td><a href="#/servers/${esc(server.serverId)}">${esc(server.name)}</a><div class="muted">${esc((server.tags || []).join(', '))}</div></td>
        <td>${esc(server.hostname || '—')}</td>
        <td>${esc(server.ip || '—')}</td>
        <td class="mono">${esc(server.apiUrl || '—')}</td>
        <td>${esc(server.pm2 || '—')}</td>
        <td>${bar(server.cpu)}</td>
        <td>${bar(server.ram)}</td>
        <td>${bar(server.disk)}</td>
        <td>${esc(server.sessions)}</td>
        <td>${esc(server.connected)}</td>
        <td>${esc(server.disconnected)}</td>
        <td>${pill(server.status)} ${server.health && server.health !== 'ok' ? pill(server.health) : ''} ${reach(server.managementReachable)}</td>
        <td>${when(server.firstRegisteredAt)}</td>
        <td>${ago(server.lastHeartbeatAt)}</td>
        ${actions ? `<td><button type="button" class="ghost" data-act="reset-server" data-id="${esc(server.serverId)}" data-name="${esc(server.name)}">Reset</button></td>` : ''}
    </tr>`)
}

async function dashboard() {
    const data = await api('/api/admin/dashboard')
    const card = data.cards
    const empty = card.servers ? '' : `<div class="panel"><h2>Belum ada server</h2><p>Isi <span class="mono">MONITORING_PROJECT_URL</span> dan <span class="mono">MONITORING_API_KEY</span> di project WAGW, lalu jalankan aplikasinya. Server akan muncul di sini tanpa ditambahkan manual.</p>${can('settings.manage') ? '<a class="btn" href="#/integration">Buka WAGW Integration</a>' : ''}</div>`
    return `${cards([
        ['Server', card.servers],
        ['Online', card.online],
        ['Offline', card.offline],
        ['Warning', card.warning],
        ['Critical', card.critical],
        ['Sesi WhatsApp', card.sessions],
        ['Tersambung', card.connected],
        ['Terputus', card.disconnected],
        ['CPU rata-rata', pct(card.avgCpu)],
        ['RAM terpakai', bytes(card.totalRamUsed)],
        ['Disk terpakai', bytes(card.totalDiskUsed)],
        ['Storage sesi', bytes(card.totalStorage)],
    ])}
    ${empty}
    <div class="charts">
        <section class="panel"><h2>CPU</h2>${chart(data.series, [{ key: 'cpu', color: '#2fbfa0', label: 'CPU %' }])}</section>
        <section class="panel"><h2>RAM</h2>${chart(data.series, [{ key: 'ram', color: '#7eb6ff', label: 'RAM %' }])}</section>
        <section class="panel"><h2>Disk</h2>${chart(data.series, [{ key: 'disk', color: '#e2b340', label: 'Disk %' }])}</section>
        <section class="panel"><h2>Jaringan</h2>${chart(data.series, [{ key: 'netRx', color: '#2fbfa0', label: 'RX' }, { key: 'netTx', color: '#7eb6ff', label: 'TX' }])}</section>
        <section class="panel"><h2>Sesi tersambung</h2>${chart(data.series, [{ key: 'sessions', color: '#2fbfa0', label: 'Connected' }])}</section>
        <section class="panel"><h2>Event loop</h2>${chart(data.series, [{ key: 'lag', color: '#e15d6a', label: 'Lag ms' }])}</section>
        <section class="panel"><h2>Frekuensi reconnect</h2>${chart(data.series, [{ key: 'reconnects', color: '#e2b340', label: 'Reconnect' }])}</section>
        <section class="panel"><h2>Pertumbuhan storage</h2>${chart(data.series, [{ key: 'storage', color: '#7eb6ff', label: 'Byte' }])}</section>
    </div>
    <section class="panel"><h2>Server</h2>${table(['Server', 'Hostname', 'IP', 'API URL', 'PM2', 'CPU', 'RAM', 'Disk', 'Sesi', 'Connected', 'Disconnected', 'Status', 'Terdaftar', 'Heartbeat'], serverRows(data.servers))}</section>
    <section class="panel"><h2>Alert terbuka</h2>${table(['Server', 'Tingkat', 'Pesan', 'Waktu'], data.alerts.map((alert) => `<tr><td>${esc(alert.serverName)}</td><td>${pill(alert.severity)}</td><td>${esc(alert.message)}</td><td>${when(alert.openedAt)}</td></tr>`))}</section>`
}

async function live() {
    const data = await api('/api/admin/dashboard')
    const blocks = data.servers.map((server) => `<article class="panel"><div class="row"><strong class="grow">${esc(server.name)}</strong>${pill(server.status)}${reach(server.managementReachable)}</div><p class="muted">${esc(server.hostname || '')} · ${esc(server.ip || '')}</p><p>CPU ${bar(server.cpu)}<br>RAM ${bar(server.ram)}<br>Disk ${bar(server.disk)}</p><p>Sesi ${esc(server.connected)}/${esc(server.sessions)} · lag ${esc(server.lag ?? '—')} ms · ${ago(server.lastHeartbeatAt)}</p></article>`)
    return `<p class="muted">Data berasal dari heartbeat dan cache. Halaman ini tidak memanggil setiap WAGW saat dibuka.</p><div class="charts">${blocks.join('') || '<p class="muted">Belum ada server.</p>'}</div>`
}

async function servers() {
    const query = new URLSearchParams()
    if (filters.serverQ) query.set('q', filters.serverQ)
    if (filters.serverStatus) query.set('status', filters.serverStatus)
    const data = await api(`/api/admin/servers?${query}`)
    const headers = ['Server', 'Hostname', 'IP', 'API URL', 'PM2', 'CPU', 'RAM', 'Disk', 'Sesi', 'Connected', 'Disconnected', 'Status', 'Terdaftar', 'Heartbeat']
    const manage = can('servers.manage')
    if (manage) headers.push('Aksi')
    const resetAll = manage ? '<button type="button" class="ghost" data-act="reset-all">Reset semua</button>' : ''
    return `<form class="toolbar" data-form="server-search"><input name="q" value="${esc(filters.serverQ)}" placeholder="Cari server"><select name="status"><option value="">Semua status</option>${['online', 'offline', 'disabled', 'revoked'].map((status) => `<option ${filters.serverStatus === status ? 'selected' : ''}>${status}</option>`).join('')}</select><button type="submit">Cari</button>${resetAll}</form><p class="muted">Reset menghapus server dari daftar beserta riwayatnya. WAGW yang sama bisa mendaftar lagi.</p>${table(headers, serverRows(data.servers, manage))}`
}

async function serverDetail(id) {
    const data = await api(`/api/admin/servers/${id}`)
    const server = data.server
    const name = server.displayName || server.name
    const thresholds = server.thresholds || {}
    const points = (data.points || []).map((point) => ({
        cpu: point.cpu,
        ram: point.ram ?? point.ramPercent,
        disk: point.disk ?? point.diskPercent,
        lag: point.lag ?? point.eventLoopLagMs,
    }))
    const sessions = (server.cache?.sessions || []).map((item) => `<tr><td><a href="#/sessions/${esc(server.serverId)}/${encodeURIComponent(item.instanceId)}">${esc(item.instanceId)}</a></td><td>${pill(item.status)}</td><td>${bytes(item.bytes)}</td></tr>`)
    const fields = ['cpuWarn', 'cpuCrit', 'ramWarn', 'ramCrit', 'diskWarn', 'diskCrit', 'lagWarn', 'lagCrit']
    return `<div class="row"><h2 class="grow">${esc(name)}</h2>${pill(server.status)} ${reach(server.managementReachable)}</div>
    <div class="row">
        ${can('servers.manage') ? `<button type="button" data-act="test" data-id="${esc(server.serverId)}">Test koneksi</button><button type="button" class="ghost" data-act="refresh" data-id="${esc(server.serverId)}">Muat ulang</button><button type="button" class="ghost" data-act="monitoring" data-id="${esc(server.serverId)}" data-enabled="${server.monitoringEnabled === false ? '1' : '0'}">${server.monitoringEnabled === false ? 'Aktifkan' : 'Nonaktifkan'}</button>` : ''}
        ${can('servers.revoke') ? `<button type="button" class="danger" data-act="revoke" data-id="${esc(server.serverId)}">Cabut akses</button><button type="button" class="danger" data-act="remove" data-id="${esc(server.serverId)}">Hapus</button>` : ''}
    </div>
    <div class="grid-2">
        <section class="panel"><h2>Identitas</h2><div class="kv"><span class="muted">UUID</span><span class="mono">${esc(server.serverId)}</span><span class="muted">Hostname</span><span>${esc(server.hostname)}</span><span class="muted">IP</span><span>${esc(server.ip)}</span><span class="muted">API URL</span><span class="mono">${esc(server.apiUrl)}</span><span class="muted">OS</span><span>${esc(server.os)}</span><span class="muted">Aplikasi</span><span>${esc(server.application?.version || '—')} · Node ${esc(server.application?.node || '—')}</span><span class="muted">Terdaftar</span><span>${when(server.firstRegisteredAt)}</span><span class="muted">Heartbeat</span><span>${ago(server.lastHeartbeatAt)}</span><span class="muted">Error API</span><span>${esc(server.managementError || '—')}</span></div></section>
        <section class="panel"><h2>Label</h2><form data-form="server" data-id="${esc(server.serverId)}" class="toolbar" style="display:grid"><input name="displayName" value="${esc(server.displayName || '')}" placeholder="Nama tampilan"><textarea name="description" placeholder="Deskripsi">${esc(server.description || '')}</textarea><input name="tags" value="${esc((server.tags || []).join(', '))}" placeholder="tag, dipisah koma"><div class="row">${fields.map((field) => `<label class="muted">${esc(field)}<br><input name="${field}" type="number" step="0.1" value="${esc(thresholds[field] ?? '')}"></label>`).join('')}</div>${can('servers.manage') ? '<button type="submit">Simpan</button>' : ''}</form></section>
    </div>
    <div class="charts"><section class="panel"><h2>Resource</h2>${chart(points, [{ key: 'cpu', color: '#2fbfa0', label: 'CPU' }, { key: 'ram', color: '#7eb6ff', label: 'RAM' }, { key: 'disk', color: '#e2b340', label: 'Disk' }])}</section><section class="panel"><h2>Event loop</h2>${chart(points, [{ key: 'lag', color: '#e15d6a', label: 'ms' }])}</section></div>
    <section class="panel"><h2>Alert</h2>${table(['Tingkat', 'Pesan', 'Waktu'], data.alerts.map((alert) => `<tr><td>${pill(alert.severity)}</td><td>${esc(alert.message)}</td><td>${when(alert.openedAt)}</td></tr>`))}</section>
    <section class="panel"><h2>Sesi cache</h2>${table(['Instance', 'Status', 'Ukuran'], sessions)}</section>
    <section class="panel"><h2>Log aplikasi</h2>${table(['Waktu', 'Tipe', 'Target', 'Status'], (server.cache?.logs || []).map((item) => `<tr><td>${when(item.at)}</td><td>${esc(item.type)}</td><td>${esc(item.target)}</td><td>${pill(item.status)}</td></tr>`))}</section>`
}

async function pm2() {
    const data = await api('/api/admin/pm2')
    return table(['Server', 'Proses', 'PID', 'Status', 'CPU', 'RAM', 'Uptime', 'Restart', 'Aksi terakhir', ''], data.processes.map((item) => `<tr>
        <td>${esc(item.serverName)}</td><td>${esc(item.name || '—')}</td><td>${esc(item.pid ?? '—')}</td><td>${pill(item.status)} ${pill(item.serverStatus)}</td>
        <td>${pct(item.cpu)}</td><td>${bytes(item.ram)}</td><td>${esc(item.uptime ?? '—')}</td><td>${esc(item.restartCount ?? 0)}</td>
        <td>${item.action ? `${pill(item.action.status)} ${esc(item.action.error || '')}` : '—'}</td>
        <td>${can('pm2.restart') && item.name ? `<button type="button" data-act="pm2" data-id="${esc(item.serverId)}" data-name="${esc(item.name)}">Restart</button>` : ''}</td>
    </tr>`))
}

async function resources() {
    const data = await api('/api/admin/resources')
    return table(['Server', 'CPU', 'RAM', 'Disk', 'RX', 'TX', 'Lag', 'Swap', 'Uptime app', 'Status'], data.servers.map((server) => `<tr><td><a href="#/servers/${esc(server.serverId)}">${esc(server.name)}</a></td><td>${bar(server.cpu)}</td><td>${bar(server.ram)} <span class="muted">${bytes(server.ramUsed)}</span></td><td>${bar(server.disk)}</td><td>${rate(server.netRx)}</td><td>${rate(server.netTx)}</td><td>${esc(server.lag ?? '—')} ms</td><td>${bytes(server.swapUsed)}</td><td>${esc(server.uptimeApp ?? '—')}</td><td>${pill(server.status)}</td></tr>`))
}

async function sessions() {
    const query = new URLSearchParams()
    if (filters.sessionQ) query.set('q', filters.sessionQ)
    if (filters.sessionStatus) query.set('status', filters.sessionStatus)
    const data = await api(`/api/admin/sessions?${query}`)
    const options = ['', 'connected', 'disconnected', 'reconnecting', 'logged_out', 'qr', 'connecting'].map((status) => `<option value="${status}" ${filters.sessionStatus === status ? 'selected' : ''}>${status || 'Semua status'}</option>`)
    return `<form class="toolbar" data-form="session-search"><input name="q" value="${esc(filters.sessionQ)}" placeholder="Cari instance atau server"><select name="status">${options.join('')}</select><button type="submit">Cari</button>${can('sessions.manage') ? '<button type="button" data-act="bulk">Bulk restart</button>' : ''}</form>
    <p class="muted">Nomor WhatsApp, nama perangkat, dan pesan terakhir tidak dikirim oleh API manajemen WAGW.</p>
    ${table(['', 'Server', 'Instance', 'Status', 'Ukuran', 'Reconnect', 'Terakhir tersambung', ''], data.sessions.map((item) => `<tr>
        <td>${can('sessions.manage') ? `<input class="pick" type="checkbox" data-server="${esc(item.serverId)}" data-id="${esc(item.instanceId)}">` : ''}</td>
        <td>${esc(item.serverName)}</td>
        <td><a href="#/sessions/${esc(item.serverId)}/${encodeURIComponent(item.instanceId)}">${esc(item.instanceId)}</a></td>
        <td>${pill(item.status)}</td><td>${bytes(item.bytes)}</td><td>${esc(item.reconnectCount || 0)}</td><td>${when(item.lastConnectedAt)}</td>
        <td class="row">${sessionButtons(item)}</td>
    </tr>`))}`
}

const sessionButtons = (item) => can('sessions.manage') ? ['restart', 'connect', 'disconnect', 'logout'].map((op) => `<button type="button" class="${op === 'logout' ? 'danger' : 'ghost'}" data-act="session" data-op="${op}" data-server="${esc(item.serverId)}" data-id="${esc(item.instanceId)}">${op}</button>`).join('') : ''

async function sessionDetail(serverId, instanceId) {
    const data = await api(`/api/admin/sessions/${serverId}/${encodeURIComponent(instanceId)}`)
    const item = data.session
    return `<h2>${esc(item.instanceId)}</h2><p>${esc(item.serverName)} ${pill(item.status)}</p><div class="row">${sessionButtons(item)}</div>
    <section class="panel"><div class="kv"><span class="muted">Ukuran</span><span>${bytes(item.bytes)}</span><span class="muted">Auth</span><span>${esc(item.authStatus || '—')}</span><span class="muted">Reconnect</span><span>${esc(item.reconnectCount || 0)}</span><span class="muted">Terakhir tersambung</span><span>${when(item.lastConnectedAt)}</span><span class="muted">Perangkat / nomor</span><span>—</span></div></section>
    ${table(['Dari', 'Ke', 'Waktu'], data.events.map((event) => `<tr><td>${pill(event.from)}</td><td>${pill(event.to)}</td><td>${when(event.at)}</td></tr>`))}`
}

async function storage() {
    const data = await api('/api/admin/storage')
    return `${table(['Server', 'Storage', 'Scan'], data.totals.map((item) => `<tr><td>${esc(item.name)}</td><td>${bytes(item.storageBytes)}</td><td>${when(item.scannedAt)}</td></tr>`))}
    ${table(['Server', 'Instance', 'Ukuran', 'Status'], data.sessions.map((item) => `<tr><td>${esc(item.serverName)}</td><td>${esc(item.instanceId)}</td><td>${bytes(item.bytes)}</td><td>${pill(item.status)}</td></tr>`))}`
}

async function connections() {
    const data = await api('/api/admin/connections')
    return table(['Waktu', 'Server', 'Instance', 'Dari', 'Ke'], data.events.map((item) => `<tr><td>${when(item.at)}</td><td>${esc(item.serverName)}</td><td>${esc(item.instanceId)}</td><td>${pill(item.from)}</td><td>${pill(item.to)}</td></tr>`))
}

async function history() {
    const servers = await api('/api/admin/servers')
    if (!filters.historyId && servers.servers[0]) filters.historyId = servers.servers[0].serverId
    const points = filters.historyId ? (await api(`/api/admin/servers/${filters.historyId}/metrics?hours=${filters.historyHours}`)).points.map((point) => ({ ...point, reconnects: point.reconnects })) : []
    const options = servers.servers.map((server) => `<option value="${esc(server.serverId)}" ${server.serverId === filters.historyId ? 'selected' : ''}>${esc(server.name)}</option>`)
    return `<div class="toolbar"><select data-filter="history-server">${options.join('')}</select><select data-filter="history-hours">${[6, 24, 72, 168].map((hour) => `<option value="${hour}" ${String(hour) === String(filters.historyHours) ? 'selected' : ''}>${hour} jam</option>`).join('')}</select></div>
    <div class="charts"><section class="panel"><h2>CPU / RAM / Disk</h2>${chart(points, [{ key: 'cpu', color: '#2fbfa0', label: 'CPU' }, { key: 'ram', color: '#7eb6ff', label: 'RAM' }, { key: 'disk', color: '#e2b340', label: 'Disk' }])}</section><section class="panel"><h2>Sesi dan reconnect</h2>${chart(points, [{ key: 'sessions', color: '#2fbfa0', label: 'Connected' }, { key: 'reconnects', color: '#e2b340', label: 'Reconnecting' }])}</section></div>`
}

async function alerts() {
    const data = await api(`/api/admin/alerts?status=${encodeURIComponent(filters.alertStatus)}`)
    return `<select data-filter="alert-status"><option value="open">Terbuka</option><option value="resolved" ${filters.alertStatus === 'resolved' ? 'selected' : ''}>Selesai</option><option value="all" ${filters.alertStatus === 'all' ? 'selected' : ''}>Semua</option></select>
    ${table(['Server', 'Jenis', 'Tingkat', 'Pesan', 'Waktu', ''], data.alerts.map((alert) => `<tr><td>${esc(alert.serverName)}</td><td>${esc(alert.kind)}</td><td>${pill(alert.severity)}</td><td>${esc(alert.message)}</td><td>${when(alert.openedAt)}</td><td>${alert.status === 'open' && can('alerts.manage') ? `<button type="button" class="ghost" data-act="resolve" data-id="${esc(alert.id)}">Tutup</button>` : esc(alert.status)}</td></tr>`))}`
}

async function logs() {
    const data = await api(`/api/admin/logs${filters.logServer ? `?serverId=${encodeURIComponent(filters.logServer)}` : ''}`)
    return table(['Waktu', 'Server', 'Tipe', 'Target', 'Status'], data.logs.map((item) => `<tr><td>${when(item.at)}</td><td>${esc(item.serverName)}</td><td>${esc(item.type)}</td><td>${esc(item.target || '—')}</td><td>${pill(item.status)}</td></tr>`))
}

async function actions() {
    const data = await api('/api/admin/actions')
    return table(['Waktu', 'Server', 'Aksi', 'Target', 'Status', 'Oleh', 'Error'], data.actions.map((item) => `<tr><td>${when(item.createdAt)}</td><td>${esc(item.serverName)}</td><td>${esc(item.type)}</td><td>${esc(item.target)}</td><td>${pill(item.status)}</td><td>${esc(item.actor)}</td><td>${esc(item.error || '—')}</td></tr>`))
}

async function registrations() {
    const data = await api('/api/admin/registrations')
    return table(['Waktu', 'Server', 'UUID', 'IP server', 'IP pengirim', 'Hasil', 'Alasan'], data.events.map((item) => `<tr><td>${when(item.at)}</td><td>${esc(item.name)}</td><td class="mono">${esc(item.serverId)}</td><td>${esc(item.ip)}</td><td>${esc(item.remoteIp)}</td><td>${pill(item.result === 'rejected' ? 'failed' : 'succeeded')}</td><td>${esc(item.reason || '—')}</td></tr>`))
}

async function users() {
    const data = await api('/api/admin/users')
    return `<form class="panel toolbar" data-form="user" style="display:grid"><h2>Pengguna baru</h2><div class="row"><input name="username" placeholder="username" required><input name="password" type="password" placeholder="password" required><select name="role"><option>viewer</option><option>operator</option><option>admin</option></select><button type="submit">Tambah</button></div></form>
    ${table(['Username', 'Peran', 'Status', 'Dibuat', ''], data.users.map((user) => `<tr><td>${esc(user.username)}</td><td>${esc(user.role)}</td><td>${user.disabled ? pill('disabled') : pill('online')}</td><td>${when(user.createdAt)}</td><td>${user.username === me.username ? '' : `<button type="button" class="danger" data-act="delete-user" data-user="${esc(user.username)}">Hapus</button>`}</td></tr>`))}`
}

async function roles() {
    const data = await api('/api/admin/roles')
    return data.roles.map((role) => `<form class="panel" data-form="role" data-name="${esc(role.name)}"><h2>${esc(role.name)}</h2><div class="row">${data.permissions.map((perm) => `<label><input type="checkbox" name="perm" value="${esc(perm.key)}" ${(role.permissions.includes('*') || role.permissions.includes(perm.key)) ? 'checked' : ''} ${role.name === 'admin' ? 'disabled' : ''}> ${esc(perm.label)}</label>`).join('')}</div>${role.name === 'admin' ? '<p class="muted">Peran admin selalu memiliki seluruh izin.</p>' : '<button type="submit">Simpan</button>'}</form>`).join('')
}

async function settingsPage(kind) {
    const data = await api('/api/admin/settings')
    if (kind === 'integration') {
        const reveal = data.apiKey ? `<div class="panel"><h2>API key baru</h2><p class="mono">${esc(data.apiKey)}</p><div class="row"><button type="button" data-act="copy-key">Salin key</button><button type="button" class="ghost" data-act="dismiss-key">Sudah disalin</button></div><p class="muted">Nilai lengkap hanya ditampilkan sampai disalin.</p></div>` : ''
        return `${reveal}<section class="panel"><div class="kv"><span class="muted">Monitoring URL</span><span>${esc(data.publicUrl)}</span><span class="muted">Registrasi</span><span class="mono">${esc(data.registrationEndpoint)}</span><span class="muted">Heartbeat</span><span class="mono">${esc(data.heartbeatEndpoint)}</span><span class="muted">Prefix key</span><span>${esc(data.apiKeyPrefix || '—')}</span><span class="muted">Dibuat</span><span>${when(data.apiKeyCreatedAt)}</span><span class="muted">Terakhir dipakai</span><span>${when(data.apiKeyLastUsedAt)}</span><span class="muted">Registrasi otomatis</span><span>${data.registrationEnabled ? pill('online') : pill('disabled')}</span><span class="muted">Server terdaftar</span><span>${esc(data.totalServers)}</span></div></section>
        <form class="panel" data-form="integration" style="display:grid;gap:8px"><h2>Pengaturan integrasi</h2><input name="publicUrl" value="${esc(data.publicUrl)}"><label class="muted"><input type="checkbox" name="registrationEnabled" ${data.registrationEnabled ? 'checked' : ''}> Registrasi otomatis aktif</label><textarea name="allowlist" placeholder="Allowlist IP registrasi, kosongkan untuk semua">${esc((data.registrationAllowlist || []).join('\n'))}</textarea><button type="submit">Simpan</button></form>
        <section class="panel"><h2>Konfigurasi untuk .env WAGW</h2><textarea id="env-box" readonly>${esc(data.envExample)}</textarea><button type="button" data-act="copy-env">Salin konfigurasi</button><div class="row" style="margin-top:8px">${data.apiKeyRevoked || !data.apiKeyPrefix ? '<button type="button" data-act="apikey" data-op="generate">Generate API key</button>' : '<button type="button" data-act="apikey" data-op="regenerate">Regenerate</button><button type="button" class="danger" data-act="apikey" data-op="revoke">Revoke</button>'}</div><p class="muted">Regenerate tidak memutus server yang sudah punya credential sendiri.</p></section>`
    }
    if (kind === 'notifications') {
        const note = data.notifications || {}
        return `<form class="panel" data-form="notifications" style="display:grid;gap:8px"><h2>Notifikasi</h2><input name="webhookUrl" value="${esc(note.webhookUrl || '')}" placeholder="Webhook URL"><label><input type="checkbox" name="onWarning" ${note.onWarning !== false ? 'checked' : ''}> Warning</label><label><input type="checkbox" name="onCritical" ${note.onCritical !== false ? 'checked' : ''}> Critical</label><label><input type="checkbox" name="onOffline" ${note.onOffline !== false ? 'checked' : ''}> Offline</label><label><input type="checkbox" name="whatsapp" ${note.whatsapp !== false ? 'checked' : ''}> Kirim juga ke WhatsApp</label><label><input type="checkbox" name="onSession" ${note.onSession !== false ? 'checked' : ''}> Sesi putus</label><label><input type="checkbox" name="summaryEnabled" ${note.summaryEnabled !== false ? 'checked' : ''}> Ringkasan harian</label><label>Jam ringkasan (WIB)<input name="summaryHour" type="number" min="0" max="23" value="${esc(note.summaryHour ?? 7)}"></label><p class="muted">WhatsApp dikirim ke nomor yang diizinkan di AI Agent. Ringkasan berisi server offline, sesi putus, dan alert terbuka.</p><button type="submit">Simpan</button></form>`
    }
    const poll = data.poll || {}
    return `<form class="panel" data-form="app" style="display:grid;gap:8px"><h2>Aplikasi</h2><label>Ambang offline (detik)<input name="offline" type="number" value="${esc(data.offlineThresholdSeconds)}"></label><div class="row"><label>PM2<input name="pm2" type="number" value="${esc(poll.pm2)}"></label><label>Summary<input name="summary" type="number" value="${esc(poll.summary)}"></label><label>Sesi<input name="sessions" type="number" value="${esc(poll.sessions)}"></label><label>Storage<input name="storage" type="number" value="${esc(poll.storage)}"></label><label>Log<input name="logs" type="number" value="${esc(poll.logs)}"></label></div><textarea name="allowlist">${esc((data.privateAllowlist || []).join('\n'))}</textarea><p class="muted">Jaringan privat hanya dihubungi bila masuk allowlist ini. Metadata cloud tetap diblokir.</p><button type="submit">Simpan</button></form>`
}

async function audit() {
    const data = await api('/api/admin/audit')
    return table(['Waktu', 'Aktor', 'Aksi', 'Detail', 'IP'], data.events.map((item) => `<tr><td>${when(item.at)}</td><td>${esc(item.actor)}</td><td>${esc(item.action)}</td><td class="mono">${esc(JSON.stringify(item.detail || {}))}</td><td>${esc(item.ip)}</td></tr>`))
}

async function ai() {
    const data = await api('/api/admin/ai')
    const wa = data.whatsapp
    const labels = { open: 'Terhubung', qr: 'Menunggu QR', connecting: 'Menyambungkan', disconnected: 'Terputus', disabled: 'Dimatikan', logged_out: 'Belum ditautkan' }
    const tone = { open: 'ok', qr: 'warn', connecting: 'warn', disconnected: 'bad', logged_out: 'bad' }[wa.status] || ''
    const manage = can('settings.manage')
    const link = wa.status === 'open' || wa.status === 'qr' || wa.status === 'connecting'
    const history = data.chats.length ? data.chats.map((item) => `<article class="qa"><div class="muted">${when(item.at)} · ${esc(item.source)} · ${esc(item.from)}</div><p><b>${esc(item.question)}</b></p><p>${esc(item.answer || item.error || '—')}</p></article>`).join('') : '<p class="muted">Belum ada pertanyaan.</p>'
    return `${cards([
        ['WhatsApp', labels[wa.status] || wa.status],
        ['Nomor bot', wa.phone || 'belum ada'],
    ])}
    <p class="muted">Model ${esc(data.model)}</p>
    ${data.configured ? '' : '<p class="error">API model belum dikonfigurasi di .env (DATAGO_BASE_URL / DATAGO_API_KEY). Bot belum bisa menjawab.</p>'}
    <div class="grid-2">
        <form class="panel" data-form="ai-ask" style="display:grid;gap:8px">
            <h2>Tanya data monitoring</h2>
            <p class="muted">Contoh tanya: server 11 yang terhubung berapa? Perintah: logout 3951, restart semua sesi, cabut akses, reset server, ubah nama. Logout, restart massal, cabut akses, reset, dan ubah nama menunggu kata LOGOUT, RESTART, REVOKE, RESET, atau SIMPAN.</p>
            <textarea name="question" maxlength="500" placeholder="Tulis pertanyaan" required></textarea>
            <button type="submit">Tanya</button>
        </form>
        <div class="panel">
            <h2>WhatsApp</h2>
            <p><span class="pill ${tone}">${esc(labels[wa.status] || wa.status || '—')}</span></p>
            <p class="muted">Pindai QR dari ponsel bot lewat Setelan, Perangkat tertaut. Nomor yang diizinkan mengirim pertanyaan ke nomor itu. Pesan dari nomor bot sendiri tidak dijawab.</p>
            ${wa.lastError ? `<p class="error">${esc(wa.lastError)}</p>` : ''}
            ${manage && wa.qr ? `<img class="qr" alt="QR WhatsApp" src="${esc(wa.qr)}">` : ''}
            ${manage ? '' : '<p class="muted">Penautan WhatsApp hanya untuk pengelola pengaturan.</p>'}
        </div>
    </div>
    ${manage ? `<form class="panel" data-form="ai-settings" style="display:grid;gap:8px"><h2>Nomor yang boleh bertanya</h2><p class="muted">Satu nomor per baris, misalnya 08123456789 atau 628123456789. Kosong berarti bot tidak membalas siapa pun. Hanya chat pribadi.</p><label><input type="checkbox" name="enabled" ${wa.enabled ? 'checked' : ''}> Bot WhatsApp aktif</label><textarea name="numbers" placeholder="628123456789">${esc((wa.allowedNumbers || []).join('\n'))}</textarea><div class="row"><button type="submit">Simpan</button>${link ? '<button class="danger" type="button" data-act="ai-logout">Putuskan</button>' : '<button class="ghost" type="button" data-act="ai-connect">Hubungkan</button>'}</div></form>` : ''}
    <div class="panel"><h2>Riwayat</h2>${history}</div>`
}

async function render(route) {
    const perm = permOf(route.name)
    if (perm && !can(perm)) return '<p class="error">Tidak diizinkan.</p>'
    if (route.name === 'servers' && route.a) return serverDetail(route.a)
    if (route.name === 'sessions' && route.a && route.b) return sessionDetail(route.a, route.b)
    const pages = { dashboard, live, servers, pm2, resources, sessions, storage, connections, history, alerts, logs, actions, registrations, users, roles, notifications: () => settingsPage('notifications'), integration: () => settingsPage('integration'), settings: () => settingsPage('settings'), audit, ai }
    return (pages[route.name] || (() => '<p class="muted">Halaman tidak ditemukan.</p>'))()
}

async function show(soft) {
    const route = current()
    const main = document.getElementById('main')
    const token = ++showToken
    if (!soft) main.innerHTML = '<p class="muted">Memuat…</p>'
    document.getElementById('title').textContent = labelOf(route.name)
    document.querySelectorAll('.nav a').forEach((link) => link.classList.toggle('active', link.dataset.nav === route.name))
    try {
        const html = await render(route)
        if (token !== showToken) return
        const top = main.scrollTop
        main.innerHTML = html
        if (soft) main.scrollTop = top
    } catch (error) {
        if (error.auth) return
        if (soft) toast(error.message)
        else main.innerHTML = `<p class="error">${esc(error.message)}</p>`
    }
}

function renderNav() {
    document.getElementById('nav').innerHTML = `<div class="brand"><div class="mark">W</div><div>WAGW<small>Monitoring Center</small></div></div>${NAV.map(([group, items]) => {
        const links = items.filter((item) => can(item[2])).map(([id, label]) => `<a href="#/${id}" data-nav="${id}">${esc(label)}</a>`).join('')
        return links ? `<div class="group">${esc(group)}</div>${links}` : ''
    }).join('')}`
    document.getElementById('who').textContent = `${me.username} · ${me.role}`
}

function showLogin() {
    clearInterval(timer)
    me = null
    document.body.classList.remove('nav-open')
    document.getElementById('app').classList.add('hidden')
    const login = document.getElementById('login')
    login.classList.remove('hidden')
    login.innerHTML = `<form data-form="login"><div class="brand"><div class="mark">W</div><div><strong>WAGW Monitoring</strong><small>Masuk untuk mengelola server</small></div></div><input name="username" placeholder="Username" autocomplete="username" required><input name="password" type="password" placeholder="Password" autocomplete="current-password" required><button type="submit">Masuk</button></form>`
}

function showApp() {
    document.getElementById('login').classList.add('hidden')
    document.getElementById('app').classList.remove('hidden')
    renderNav()
    show(false)
    clearInterval(timer)
    timer = setInterval(() => {
        const route = current()
        const livePages = ['dashboard', 'live', 'servers', 'pm2', 'resources', 'sessions', 'alerts', 'actions', 'logs', 'ai']
        if (!livePages.includes(route.name) || route.a) return
        if (document.querySelector('input:focus, textarea:focus, select:focus, .pick:checked')) return
        if (!document.getElementById('modal').classList.contains('hidden')) return
        show(true)
    }, 5000)
}

document.addEventListener('submit', async (event) => {
    const form = event.target
    if (!(form instanceof HTMLFormElement) || !form.dataset.form) return
    event.preventDefault()
    try {
        if (form.dataset.form === 'login') {
            await api('/api/admin/login', { method: 'POST', body: { username: form.username.value, password: form.password.value } })
            me = await api('/api/admin/me')
            showApp()
            return
        }
        if (form.dataset.form === 'server-search') {
            filters.serverQ = form.q.value.trim()
            filters.serverStatus = form.status.value
        }
        if (form.dataset.form === 'session-search') {
            filters.sessionQ = form.q.value.trim()
            filters.sessionStatus = form.status.value
        }
        if (form.dataset.form === 'server') {
            const body = {
                displayName: form.displayName.value,
                description: form.description.value,
                tags: form.tags.value.split(',').map((item) => item.trim()).filter(Boolean),
                thresholds: Object.fromEntries(['cpuWarn', 'cpuCrit', 'ramWarn', 'ramCrit', 'diskWarn', 'diskCrit', 'lagWarn', 'lagCrit'].map((key) => [key, form[key].value])),
            }
            await api(`/api/admin/servers/${form.dataset.id}`, { method: 'PATCH', body })
            toast('Server disimpan')
        }
        if (form.dataset.form === 'integration') {
            await api('/api/admin/settings/integration', { method: 'PUT', body: { publicUrl: form.publicUrl.value, registrationEnabled: form.registrationEnabled.checked, registrationAllowlist: form.allowlist.value } })
            toast('Integrasi disimpan')
        }
        if (form.dataset.form === 'notifications') {
            await api('/api/admin/settings/notifications', { method: 'PUT', body: { webhookUrl: form.webhookUrl.value, onWarning: form.onWarning.checked, onCritical: form.onCritical.checked, onOffline: form.onOffline.checked, whatsapp: form.whatsapp.checked, onSession: form.onSession.checked, summaryEnabled: form.summaryEnabled.checked, summaryHour: Number(form.summaryHour.value) } })
            toast('Notifikasi disimpan')
        }
        if (form.dataset.form === 'app') {
            await api('/api/admin/settings/app', { method: 'PUT', body: { offlineThresholdSeconds: Number(form.offline.value), poll: { pm2: Number(form.pm2.value), summary: Number(form.summary.value), sessions: Number(form.sessions.value), storage: Number(form.storage.value), logs: Number(form.logs.value) }, privateAllowlist: form.allowlist.value } })
            toast('Pengaturan disimpan')
        }
        if (form.dataset.form === 'ai-settings') {
            await api('/api/admin/ai/whatsapp', { method: 'PUT', body: { enabled: form.enabled.checked, allowedNumbers: form.numbers.value } })
            toast('Pengaturan bot disimpan')
        }
        if (form.dataset.form === 'ai-ask') {
            await api('/api/admin/ai/ask', { method: 'POST', body: { question: form.question.value } })
            toast('Pertanyaan dijawab')
        }
        if (form.dataset.form === 'user') {
            await api('/api/admin/users', { method: 'POST', body: { username: form.username.value, password: form.password.value, role: form.role.value } })
            toast('Pengguna ditambah')
        }
        if (form.dataset.form === 'role') {
            const permissions = [...form.querySelectorAll('input[name=perm]:checked')].map((input) => input.value)
            await api(`/api/admin/roles/${form.dataset.name}`, { method: 'PUT', body: { permissions } })
            toast('Peran disimpan')
        }
        show(true)
    } catch (error) {
        toast(error.message)
    }
})

document.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-act]')
    if (!button || event.target.closest('#modal')) return
    const act = button.dataset.act
    if (act === 'menu') {
        document.body.classList.toggle('nav-open')
        return
    }
    button.disabled = true
    try {
        if (act === 'ai-connect') {
            await api('/api/admin/ai/whatsapp/connect', { method: 'POST', body: {} })
            toast('WhatsApp dihubungkan')
            show(true)
            return
        }
        if (act === 'ai-logout') {
            if (!await ask({ title: 'Putuskan WhatsApp', text: 'Sesi bot dihapus. Ponsel harus memindai QR baru.', confirm: 'LOGOUT', expect: 'LOGOUT', danger: true })) return
            await api('/api/admin/ai/whatsapp/logout', { method: 'POST', body: { confirm: 'LOGOUT' } })
            toast('WhatsApp diputus')
            show(true)
            return
        }
        if (act === 'logout-user') {
            await api('/api/admin/logout', { method: 'POST', body: {} })
            showLogin()
            return
        }
        if (act === 'copy-env') {
            await navigator.clipboard.writeText(document.getElementById('env-box').value)
            toast('Konfigurasi disalin')
        }
        if (act === 'copy-key') {
            const key = document.querySelector('.panel .mono')?.textContent || ''
            await navigator.clipboard.writeText(key)
            toast('API key disalin')
        }
        if (act === 'dismiss-key') {
            await api('/api/admin/settings/api-key', { method: 'POST', body: { action: 'dismiss' } })
            show(true)
        }
        if (act === 'apikey') {
            const op = button.dataset.op
            if (op === 'regenerate' && !await ask({ title: 'Regenerate API key', text: 'Key lama tidak bisa dipakai untuk registrasi baru. Server yang sudah terdaftar tetap jalan.', confirm: 'REGENERATE', expect: 'REGENERATE', danger: true })) return
            if (op === 'revoke' && !await ask({ title: 'Revoke API key', text: 'Registrasi baru ditolak sampai key dibuat lagi. Heartbeat server lama tetap jalan.', confirm: 'REVOKE', expect: 'REVOKE', danger: true })) return
            await api('/api/admin/settings/api-key', { method: 'POST', body: { action: op, confirm: op === 'regenerate' ? 'REGENERATE' : (op === 'revoke' ? 'REVOKE' : '') } })
            toast('API key diperbarui')
            show(true)
        }
        if (act === 'test' || act === 'refresh') {
            await api(`/api/admin/servers/${button.dataset.id}/${act === 'test' ? 'test' : 'refresh'}`, { method: 'POST', body: {} })
            toast(act === 'test' ? 'Koneksi berhasil' : 'Cache dimuat ulang')
            show(true)
        }
        if (act === 'monitoring') {
            await api(`/api/admin/servers/${button.dataset.id}/monitoring`, { method: 'POST', body: { enabled: button.dataset.enabled === '1' } })
            show(true)
        }
        if (act === 'reset-server') {
            const ok = await ask({
                title: 'Reset server',
                text: `${button.dataset.name} dihapus dari daftar beserta riwayatnya. WAGW yang sama bisa mendaftar lagi.`,
                confirm: 'RESET',
                expect: 'RESET',
                danger: true,
            })
            if (!ok) return
            await api(`/api/admin/servers/${button.dataset.id}/reset`, { method: 'POST', body: { confirm: 'RESET' } })
            toast('Server dihapus')
            show(true)
        }
        if (act === 'reset-all') {
            const ok = await ask({
                title: 'Reset semua server',
                text: 'Server yang sedang tampil di daftar ini dihapus beserta riwayatnya. WAGW yang sama bisa mendaftar lagi.',
                confirm: 'RESET',
                expect: 'RESET',
                danger: true,
            })
            if (!ok) return
            const result = await api('/api/admin/servers/reset-all', {
                method: 'POST',
                body: { confirm: 'RESET', q: filters.serverQ, status: filters.serverStatus },
            })
            toast(`${result.count} server dihapus`)
            show(true)
        }
        if (act === 'revoke' && await ask({ title: 'Cabut akses', text: 'Server yang dicabut tidak bisa aktif lagi lewat heartbeat atau registrasi.', confirm: 'REVOKE', expect: 'REVOKE', danger: true })) {
            await api(`/api/admin/servers/${button.dataset.id}/revoke`, { method: 'POST', body: { confirm: 'REVOKE' } })
            toast('Akses dicabut')
            show(true)
        }
        if (act === 'remove' && await ask({ title: 'Hapus server', text: 'Server dihapus dari dashboard. WAGW yang sama bisa mendaftar lagi sebagai server baru.', confirm: 'REMOVE', expect: 'REMOVE', danger: true })) {
            await api(`/api/admin/servers/${button.dataset.id}`, { method: 'DELETE', body: { confirm: 'REMOVE' } })
            location.hash = '#/servers'
        }
        if (act === 'pm2' && await ask({ title: 'Restart PM2', text: `Restart hanya untuk proses ${button.dataset.name}.`, confirm: 'RESTART', danger: true })) {
            await api(`/api/admin/servers/${button.dataset.id}/pm2/restart`, { method: 'POST', body: { name: button.dataset.name, confirm: 'RESTART', idempotencyKey: crypto.randomUUID() } })
            toast('Restart dikirim. Menunggu heartbeat baru.')
            show(true)
        }
        if (act === 'session') {
            const spec = {
                restart: ['Restart sesi', 'Restart menyambungkan ulang sesi tanpa menghapus auth.', 'RESTART', 'restart'],
                connect: ['Sambungkan sesi', 'Mencoba menyambungkan sesi.', 'CONNECT', 'connect'],
                disconnect: ['Putuskan sesi', 'Socket ditutup. Auth tetap tersimpan.', 'DISCONNECT', 'disconnect'],
                logout: ['Logout sesi', 'Logout menghapus sesi WhatsApp. Perangkat harus memindai QR lagi.', 'LOGOUT', 'logout'],
            }[button.dataset.op]
            const expect = button.dataset.op === 'logout' ? 'LOGOUT' : ''
            if (!await ask({ title: spec[0], text: spec[1], confirm: spec[2], expect, danger: button.dataset.op === 'logout' })) return
            await api(`/api/admin/sessions/${button.dataset.server}/${encodeURIComponent(button.dataset.id)}/${spec[3]}`, { method: 'POST', body: { confirm: spec[2], idempotencyKey: crypto.randomUUID() } })
            toast('Aksi sesi dikirim')
            show(true)
        }
        if (act === 'bulk') {
            const items = [...document.querySelectorAll('.pick:checked')].map((item) => ({ serverId: item.dataset.server, instanceId: item.dataset.id }))
            if (!items.length || items.length > 20) {
                toast('Pilih 1 sampai 20 sesi.')
                return
            }
            if (!await ask({ title: 'Bulk restart', text: `${items.length} sesi akan di-restart tanpa menghapus auth.`, confirm: 'RESTART', danger: true })) return
            await api('/api/admin/sessions/bulk/restart', { method: 'POST', body: { confirm: 'RESTART', items, idempotencyKey: crypto.randomUUID() } })
            toast('Bulk restart dikirim')
            show(true)
        }
        if (act === 'resolve') {
            await api(`/api/admin/alerts/${button.dataset.id}/resolve`, { method: 'POST', body: {} })
            show(true)
        }
        if (act === 'delete-user' && await ask({ title: 'Hapus pengguna', text: `Hapus ${button.dataset.user}?`, confirm: 'Hapus', danger: true })) {
            await api(`/api/admin/users/${encodeURIComponent(button.dataset.user)}`, { method: 'DELETE', body: {} })
            show(true)
        }
    } catch (error) {
        if (!error.auth) toast(error.message)
    } finally {
        button.disabled = false
    }
})

document.addEventListener('change', (event) => {
    const filter = event.target.dataset.filter
    if (filter === 'history-server') filters.historyId = event.target.value
    if (filter === 'history-hours') filters.historyHours = event.target.value
    if (filter === 'alert-status') filters.alertStatus = event.target.value
    if (filter) show(true)
})

document.getElementById('modal').addEventListener('click', (event) => {
    if (event.target.id === 'modal' && event.target._close) {
        event.target._close(null)
    }
})

window.addEventListener('hashchange', () => {
    document.body.classList.remove('nav-open')
    if (me) show(false)
})

async function boot() {
    try {
        me = await api('/api/admin/me')
        showApp()
    } catch (error) {
        showLogin()
        if (!error.auth && error.message !== 'Login diperlukan.') toast(error.message)
    }
}

boot()
