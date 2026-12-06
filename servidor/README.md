# Túnel — relay VPS-only

Relay del Túnel en la VPS: API y WebSocket de control, sin HTML. El WebSocket
solo lleva el saludo, el estado, el anuncio de archivos y el heartbeat; los
bytes viajan por HTTP en streaming (`POST /subir` y `GET /bajar`).

No hay base de datos ni archivos temporales. El estado de la sesión vive en un
`Map` en memoria; los bytes pasan por un buffer acotado y no se escriben a
disco.

## Rutas

| Método | Ruta | Qué hace |
|---|---|---|
| `POST` | `/session` | Crea sesión; `{ modo }` opcional; devuelve `{ codigo, ttl }` |
| `GET` | `/ws/:codigo?rol=pc\|emisor&cid=...` | WebSocket de control |
| `POST` | `/subir/:codigo` | Subida del celular, con `X-Token`, `X-Id`, `X-Nombre`, `X-Tipo`, `X-Bytes`, `X-Desde` |
| `GET` | `/bajar/:codigo/:id` | Bajada de la PC, con `X-Token` y `X-Desde` |
| `GET` | `/health` | `{ ok, ttl, sesiones, uptime }` |

El control usa `bienvenida`, `estado`, `item`, `listo`, `progreso`, `item-ok`,
`item-error`, `ping`, `pong` y `latido`. El servidor no reenvía otro tipo.

## Límites

| Qué | Valor |
|---|---|
| TTL de sesión | 30 min deslizante (`TTL_SESION_MS=1800000`) |
| Foto | 5 MiB |
| Archivo | 50 MiB |
| Archivos por sesión | 20 |
| Sesiones nuevas/hora/IP | 300 |
| Sesiones vivas/IP | 150 |
| Sesiones vivas globales | 400 |
| Transferencias simultáneas | 20 |
| Buffer por transferencia | 4 MiB |

Se configuran por entorno: `TTL_SESION_MS`, `LIMITE_HORA_IP`,
`LIMITE_VIVAS_IP`, `LIMITE_VIVAS_TOTAL`, `LIMITE_TRANSFERENCIAS`.

## Despliegue

La VPS es Database Mart (Kansas City). Node escucha **solo** en
`127.0.0.1:8788`; la entrada es Cloudflare Tunnel.

```bash
sudo useradd --system --home-dir /opt/tunel --create-home --shell /usr/sbin/nologin tunel
sudo useradd --system --home-dir /var/lib/cloudflared --create-home --shell /usr/sbin/nologin cloudflared
sudo git clone https://github.com/choquevolqueta/new-porta /opt/tunel
sudo chown -R tunel:tunel /opt/tunel
sudo chmod 750 /opt/tunel
sudo -u tunel sh -c 'cd /opt/tunel/servidor && npm ci --omit=dev'

sudo install -m 644 /opt/tunel/servidor/sistema/tunel.service /etc/systemd/system/tunel.service
sudo install -m 644 /opt/tunel/servidor/sistema/cloudflared-tunel.service /etc/systemd/system/cloudflared-tunel.service

sudo install -d -m 750 -o root -g root /etc/tunel
sudo sh -c 'umask 077; printf "TUNNEL_TOKEN=%s\n" "TOKEN_DEL_PANEL" > /etc/tunel/cloudflared.env'
sudo chown root:root /etc/tunel/cloudflared.env
sudo chmod 600 /etc/tunel/cloudflared.env

sudo systemd-analyze verify /etc/systemd/system/tunel.service /etc/systemd/system/cloudflared-tunel.service
sudo systemctl daemon-reload
sudo systemctl enable --now cloudflared-tunel tunel
curl -s http://127.0.0.1:8788/health
```

En el panel del túnel, el `Public Hostname` apunta a `http://127.0.0.1:8788`.

## Staging (solo aceptación)

Antes de mover el dominio, el cliente nuevo se prueba en un subdominio temporal.
El relay sigue en `tunel-prueba.choquevolqueta.com` y el cliente se sirve desde
el mismo repo en `127.0.0.1:8081`:

```bash
sudo install -m 644 /opt/tunel/servidor/sistema/tunel-web.service /etc/systemd/system/tunel-web.service
sudo systemctl daemon-reload
sudo systemctl enable --now tunel-web
```

En la PC se abre:

```
https://tunel-web-prueba.choquevolqueta.com/tunel/?api=https://tunel-prueba.choquevolqueta.com
```

El `?api=` solo se acepta para orígenes de la lista de `tunel/nucleo.js`. El
origen `https://tunel-web-prueba.choquevolqueta.com` está en `ORIGENES` de
`index.js` solo para esta etapa. `tunel-web.service` y ese origen se retiran
cuando `tunel.choquevolqueta.com` ya sirva el cliente nuevo.

## Seguridad

- Usuarios separados: `tunel` para Node, `cloudflared` para el conector. El
  proceso Node no puede leer el token del túnel.
- `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp`,
  `ReadOnlyPaths=/opt/tunel`, `CapabilityBoundingSet=`, `NoNewPrivileges`.
- `MemorySwapMax=0` y `LimitCORE=0`: la RAM no termina en swap ni en un core
  dump con bytes de archivos.
- Sin base de datos ni archivos temporales; el estado es un `Map` en memoria.
- La IP se toma de `CF-Connecting-IP` solo desde loopback; si no, bucket
  `local`.
- El journal no debe contener nombres, contenidos ni tokens.
- La VPS ve los bytes en memoria: es el trade-off de VPS-only. E2E queda para
  una v2. Docker/Podman no se usa en esta versión.

## Pruebas

```bash
cd servidor
npm test
LIMITE_TRANSFERENCIAS=100 npm start
# en otra terminal:
CARGA_API=http://127.0.0.1:8788 npm run carga -- 100
```

`npm test` incluye unitarios e integración. La prueba de carga se corre con el
servidor arrancado con `LIMITE_TRANSFERENCIAS=100`; en operación el default es
20. La prueba válida de latencia es desde la red real del local, no desde la
VPS.

## Rollback

El Worker sigue desplegado como respaldo. Para volver:

1. Revertir el cliente al commit anterior (el que habla con el Worker).
2. Restaurar el bloque `[[routes]]` de `worker/wrangler.toml`.
3. `cd worker && npx.cmd wrangler deploy`.
4. Devolver `tunel.choquevolqueta.com` al Worker.

El protocolo nuevo no lo entiende el Worker; no alcanza con mover el DNS.
