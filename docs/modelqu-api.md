# Modelqu Integration API

Versi: 1.0.0  
Base URL: `https://127.0.0.1:8790`  
Model default: `qwen2.5:3b`

## Ringkasan

API HTTP untuk mengintegrasikan aplikasi ke model lokal Ollama melalui Modelqu.

| Method | Path | Auth | Keterangan |
| --- | --- | --- | --- |
| GET | `/api/v1/health` | Tidak | Status API & Ollama |
| GET | `/api/v1/models` | Opsional* | Daftar model |
| POST | `/api/v1/chat` | Opsional* | Chat multi-turn |
| POST | `/api/v1/generate` | Opsional* | Generate dari prompt |
| GET | `/v1/models` | Opsional* | OpenAI-compatible models |
| POST | `/v1/chat/completions` | Opsional* | OpenAI-compatible chat |
| GET | `/api/v1/docs.md` | Tidak | Unduh dokumentasi Markdown |
| GET | `/api/v1/openapi.json` | Tidak | Spesifikasi OpenAPI 3 |

\* Auth aktif hanya jika env `MODELQU_API_KEY` di-set. Kirim header `Authorization: Bearer <key>` atau `X-Api-Key: <key>`.

## GET /api/v1/health

```bash
curl -s https://127.0.0.1:8790/api/v1/health
```

## GET /api/v1/models

```bash
curl -s https://127.0.0.1:8790/api/v1/models
```

## POST /api/v1/chat

```bash
curl -s https://127.0.0.1:8790/api/v1/chat \
  -H "Content-Type: application/json" \
  -d '{
    "model": "qwen2.5:3b",
    "messages": [
      {"role": "user", "content": "Halo"}
    ],
    "stream": false,
    "temperature": 0.2
  }'
```

### Body

```json
{
  "model": "qwen2.5:3b",
  "messages": [
    { "role": "system", "content": "Jawab singkat." },
    { "role": "user", "content": "Apa itu API?" }
  ],
  "stream": false,
  "temperature": 0.2,
  "system": "opsional, alternatif system message"
}
```

### Response

```json
{
  "id": "chat_...",
  "model": "qwen2.5:3b",
  "message": { "role": "assistant", "content": "..." },
  "done": true
}
```

## POST /api/v1/generate

```bash
curl -s https://127.0.0.1:8790/api/v1/generate \
  -H "Content-Type: application/json" \
  -d '{
    "model": "qwen2.5:3b",
    "prompt": "Jelaskan REST API dalam 1 kalimat"
  }'
```

## OpenAI-compatible

Base URL SDK: `https://127.0.0.1:8790/v1`

```bash
curl -s https://127.0.0.1:8790/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "qwen2.5:3b",
    "messages": [
      {"role": "user", "content": "Halo"}
    ]
  }'
```

### Node.js (openai SDK)

```js
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "https://127.0.0.1:8790/v1",
  apiKey: "modelqu",
});

const res = await client.chat.completions.create({
  model: "qwen2.5:3b",
  messages: [{ role: "user", content: "Halo" }],
});
console.log(res.choices[0].message.content);
```

### JavaScript fetch

```js
const res = await fetch("https://127.0.0.1:8790/api/v1/chat", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    model: "qwen2.5:3b",
    messages: [{ role: "user", content: "Halo" }],
  }),
});
const data = await res.json();
console.log(data.message.content);
```

### Python

```python
import requests

r = requests.post(
    "https://127.0.0.1:8790/api/v1/chat",
    json={
        "model": "qwen2.5:3b",
        "messages": [{"role": "user", "content": "Halo"}],
    },
)
print(r.json()["message"]["content"])
```

## Environment

| Variabel | Default | Keterangan |
| --- | --- | --- |
| `MODELQU_API_PORT` | `8790` | Port API |
| `OLLAMA_HOST` | `http://127.0.0.1:11434` | Host Ollama |
| `MODELQU_DEFAULT_MODEL` | `qwen2.5:3b` | Model default |
| `MODELQU_API_KEY` | (kosong) | Aktifkan auth jika diisi |

## Catatan

- Via Vite proxy: gunakan origin UI (mis. `http://127.0.0.1:5173`) — path sama.
- Streaming: set `"stream": true` — response SSE (`text/event-stream`).
