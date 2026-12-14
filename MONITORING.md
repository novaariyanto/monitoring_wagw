# Monitoring otomatis

WAGW mendaftarkan dirinya ke Monitoring Center. Server tidak perlu ditambahkan manual.

Isi `.env` lalu restart:

```env
MONITORING_PROJECT_URL=https://monitoring.domain.com
MONITORING_API_KEY=secret-api-key
```

Kalau URL atau API key kosong, WAGW tetap jalan tanpa monitoring.

## Alur

1. Saat pertama kali jalan, UUID server disimpan di `config/monitoring-state.json`. UUID ini tidak berubah saat restart, ganti IP, hostname, atau port.
2. `POST {MONITORING_PROJECT_URL}/api/agents/v1/register` memakai API key global dan mengirim `proof` bila credential lama sudah ada.
3. Center mengembalikan `agentToken` untuk heartbeat dan `managementToken` untuk API manajemen. Keduanya disimpan di file state, mode `0600` bila sistem mendukung.
4. Heartbeat `POST /api/agents/v1/heartbeat` memakai `agentToken`, satu timer untuk seluruh proses, default 30 detik. Gagal akses tidak menghentikan WhatsApp. Jeda naik bertahap sampai 5 menit. Payload lama tidak ditumpuk.

## API manajemen

Base: `/api/monitoring/v1`

Header: `Authorization: Bearer <managementToken>`

API key global ditolak. Logout wajib body `{ "confirm": "LOGOUT" }`. Restart sesi tidak menghapus auth. Disconnect hanya menutup socket. Restart PM2 hanya untuk `MONITORING_PM2_PROCESS_NAME` atau nama proses PM2 saat ini, bukan `all`.

Spesifikasi ada di `docs/monitoring-openapi.yaml`.

## Kontrak yang diharapkan dari Center

Registrasi sukses HTTP 2xx:

```json
{
  "data": {
    "registered": true,
    "serverId": "uuid-yang-dikirim",
    "agentToken": "token-heartbeat",
    "managementToken": "token-api"
  }
}
```

Registrasi ulang dengan UUID sama harus menolak bila `proof` tidak cocok dengan token yang pernah diterbitkan.
