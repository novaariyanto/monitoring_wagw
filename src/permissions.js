const PERMISSIONS = [
    ['dashboard.view', 'Lihat dashboard'],
    ['servers.view', 'Lihat server'],
    ['servers.manage', 'Ubah server dan uji koneksi'],
    ['servers.revoke', 'Cabut akses atau hapus server'],
    ['sessions.view', 'Lihat sesi'],
    ['sessions.manage', 'Kelola sesi'],
    ['pm2.view', 'Lihat PM2'],
    ['pm2.restart', 'Restart PM2'],
    ['alerts.view', 'Lihat alert'],
    ['alerts.manage', 'Tutup alert'],
    ['logs.view', 'Lihat log'],
    ['actions.view', 'Lihat riwayat aksi'],
    ['users.manage', 'Kelola pengguna'],
    ['roles.manage', 'Kelola peran'],
    ['settings.manage', 'Kelola pengaturan'],
    ['audit.view', 'Lihat audit dan registrasi'],
]

const viewPermissions = PERMISSIONS.map(([key]) => key).filter((key) => key.endsWith('.view'))

const DEFAULT_ROLES = [
    { name: 'admin', permissions: ['*'] },
    {
        name: 'operator',
        permissions: [...viewPermissions, 'servers.manage', 'sessions.manage', 'pm2.restart', 'alerts.manage'],
    },
    { name: 'viewer', permissions: viewPermissions },
]

const allowed = (user, permission) => {
    const list = user?.permissions || []
    return list.includes('*') || list.includes(permission)
}

export { PERMISSIONS, DEFAULT_ROLES, allowed }
