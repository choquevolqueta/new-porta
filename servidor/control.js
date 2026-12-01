// WebSocket de control: saludo, tokens, estado, anuncio de archivos y
// heartbeat. Los bytes no pasan por acá.

import { WebSocketServer } from "ws";
import { normalizarCodigo } from "../worker/src/sesion.js";

const INTERVALO_PING_MS = 30_000;
const ESPERA_PONG_MS = 60_000;

const enviar = (socket, mensaje) => {
  if (!socket || socket.readyState !== 1) return false;
  try {
    socket.send(JSON.stringify(mensaje));
    return true;
  } catch {
    return false;
  }
};

const avisarEstado = (sesion) => {
  if (sesion.pc) enviar(sesion.pc, { type: "estado", emisor: Boolean(sesion.emisor) });
};

export function conectarControl({ servidor, almacen, transferencias }) {
  const wss = new WebSocketServer({ noServer: true });

  servidor.on("upgrade", (req, socket, head) => {
    let url;
    let ruta;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
      ruta = url.pathname.match(/^\/ws\/([^/]+)$/);
    } catch {
      socket.destroy();
      return;
    }
    if (!ruta) {
      socket.destroy();
      return;
    }

    let codigo;
    try {
      codigo = normalizarCodigo(decodeURIComponent(ruta[1]));
    } catch {
      socket.destroy();
      return;
    }

    const rol = url.searchParams.get("rol") === "emisor" ? "emisor" : "pc";
    const cid = url.searchParams.get("cid") ?? "";
    const sesion = codigo.length === 8 ? almacen.obtener(codigo) : null;

    if (!sesion || !cid) {
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.close(sesion ? 4001 : 4002, sesion ? "sin-cid" : "expirada");
      });
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      const conexion = almacen.conectarRol(sesion, rol, cid, ws);
      if (!conexion.ok) {
        ws.close(conexion.codigo, conexion.motivo);
        return;
      }

      enviar(ws, { type: "bienvenida", token: conexion.token });

      avisarEstado(sesion);

      const reloj = setInterval(() => {
        const ultimo = sesion.ultimoPong[rol] ?? 0;
        if (Date.now() - ultimo > ESPERA_PONG_MS) {
          try {
            ws.close(4002, "sin pong");
          } catch {}
          return;
        }
        enviar(ws, { type: "ping" });
      }, INTERVALO_PING_MS);
      reloj.unref?.();

      ws.on("message", (data) => {
        let mensaje;
        try {
          mensaje = JSON.parse(String(data));
        } catch {
          return;
        }
        if (!mensaje || typeof mensaje !== "object") return;

        if (mensaje.type === "pong") {
          sesion.ultimoPong[rol] = Date.now();
          return;
        }
        if (mensaje.type === "latido") {
          if (rol === "pc") almacen.tocar(sesion);
          return;
        }

        if (mensaje.type === "item") {
          if (rol !== "emisor") return;
          if (typeof mensaje.id !== "string" || !mensaje.id) return;
          if (typeof mensaje.nombre !== "string") return;
          if (typeof mensaje.tipo !== "string") return;
          if (!Number.isFinite(mensaje.bytes) || mensaje.bytes <= 0) return;

          const cuenta = almacen.contarArchivo(sesion, mensaje.id);
          if (!cuenta.ok) {
            enviar(ws, { type: "item-error", id: mensaje.id, motivo: cuenta.error });
            return;
          }

          if (transferencias?.anunciar) {
            const anuncio = transferencias.anunciar({
              codigo: sesion.codigo,
              id: mensaje.id,
              nombre: mensaje.nombre,
              tipo: mensaje.tipo,
              bytes: mensaje.bytes,
            });
            if (!anuncio.ok) {
              enviar(ws, { type: "item-error", id: mensaje.id, motivo: anuncio.error });
              return;
            }
          }

          enviar(sesion.pc, {
            type: "item",
            id: mensaje.id,
            nombre: mensaje.nombre,
            tipo: mensaje.tipo,
            bytes: mensaje.bytes,
          });
          return;
        }

        if (mensaje.type === "item-ok" || mensaje.type === "item-error") {
          if (rol === "pc") enviar(sesion.emisor, mensaje);
          return;
        }

        if (mensaje.type === "progreso") {
          if (rol !== "emisor") return;
          almacen.tocar(sesion);
          enviar(sesion.pc, mensaje);
        }
      });

      ws.on("close", () => {
        clearInterval(reloj);
        almacen.soltarRol(sesion, rol, ws);
        if (rol === "emisor") avisarEstado(sesion);
      });

      ws.on("error", () => {
        clearInterval(reloj);
      });
    });
  });

  return wss;
}
