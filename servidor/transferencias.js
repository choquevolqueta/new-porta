// Puente de una transferencia: la PC abre la bajada, el celular sube, y los
// bytes van de un stream al otro con backpressure. No hay base de datos ni
// archivos temporales.

import { Transform, pipeline } from "node:stream";

const claveDe = (codigo, id) => `${codigo}:${id}`;

const error = (motivo) => ({ ok: false, error: motivo });

export function crearPuente({
  maxSimultaneas = 20,
  bufferMax = 4 * 1024 * 1024,
  esperaBajadaMs = 10_000,
} = {}) {
  const anuncios = new Map();
  const bajadas = new Map();

  function anunciar({ codigo, id, nombre, tipo, bytes }) {
    if (!codigo || !id || !nombre || !tipo) return error("datos");
    if (!Number.isFinite(bytes) || bytes <= 0) return error("datos");

    const clave = claveDe(codigo, id);
    if (anuncios.has(clave)) return { ok: true };
    anuncios.set(clave, { codigo, id, nombre, tipo, bytes, recibidos: 0 });
    return { ok: true };
  }

  function registrarBajada({ codigo, id, desde, res, headers = {} }) {
    const clave = claveDe(codigo, id);
    const anuncio = anuncios.get(clave);
    if (!anuncio) return error("sin-anuncio");
    if (bajadas.has(clave)) return error("ocupada");
    if (!Number.isInteger(desde) || desde < 0 || desde > anuncio.bytes) {
      return error("rango");
    }
    if (desde !== anuncio.recibidos) return { ok: false, error: "rango", recibidos: anuncio.recibidos };
    if (bajadas.size >= maxSimultaneas) return error("capacidad");

    let resolver;
    let rechazar;
    const espera = new Promise((resolverPromesa, rechazarPromesa) => {
      resolver = resolverPromesa;
      rechazar = rechazarPromesa;
    });

    const bajada = {
      clave,
      res,
      headers,
      desde,
      espera,
      resolver,
      rechazar,
      activa: false,
      reloj: null,
    };

    bajada.reloj = setTimeout(() => {
      if (bajadas.get(clave) !== bajada || bajada.activa) return;
      bajadas.delete(clave);
      try {
        if (!res.headersSent) res.writeHead(504, { ...headers, "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "sin-subida" }));
      } catch {}
      rechazar(new Error("sin-subida"));
    }, esperaBajadaMs);
    bajada.reloj.unref?.();

    // Si el navegador corta la bajada, el ServerResponse puede emitir un
    // "error" sin listener. Se captura para que no tumbe el proceso.
    bajada.res.on?.("error", (fallo) => {
      bajada.rechazar(fallo);
      try {
        bajada.res.destroy();
      } catch {}
    });

    bajadas.set(clave, bajada);
    return { ok: true, espera };
  }

  function registrarSubida({ codigo, id, desde, total, req }) {
    const clave = claveDe(codigo, id);
    const anuncio = anuncios.get(clave);
    if (!anuncio) return error("sin-anuncio");

    const bajada = bajadas.get(clave);
    if (!bajada) return error("sin-pc");
    if (bajada.activa) return error("ocupada");
    if (!Number.isInteger(desde) || desde !== anuncio.recibidos) {
      return { ok: false, error: "rango", recibidos: anuncio.recibidos };
    }
    if (!Number.isInteger(total) || total !== anuncio.bytes) {
      return { ok: false, error: "rango", recibidos: anuncio.recibidos };
    }

    bajada.activa = true;
    clearTimeout(bajada.reloj);

    try {
      bajada.res.writeHead(200, {
        ...bajada.headers,
        "Content-Type": anuncio.tipo,
        "Content-Length": String(anuncio.bytes - desde),
        "X-Nombre": encodeURIComponent(anuncio.nombre),
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(anuncio.nombre)}`,
      });
    } catch (e) {
      bajadas.delete(clave);
      bajada.rechazar(new Error("sin-pc"));
      return error("sin-pc");
    }

    let resolver;
    let rechazar;
    const espera = new Promise((resolverPromesa, rechazarPromesa) => {
      resolver = resolverPromesa;
      rechazar = rechazarPromesa;
    });

    const medidor = new Transform({
      highWaterMark: bufferMax,
      transform(trozo, _codificacion, siguiente) {
        anuncio.recibidos += trozo.length;
        if (anuncio.recibidos > anuncio.bytes) {
          siguiente(new Error("grande"));
          return;
        }
        siguiente(null, trozo);
      },
    });

    pipeline(req, medidor, bajada.res, (fallo) => {
      bajadas.delete(clave);
      if (fallo) {
        try {
          bajada.res.destroy();
        } catch {}
        bajada.rechazar(fallo);
        rechazar(fallo);
        return;
      }
      const completo = anuncio.recibidos >= anuncio.bytes;
      if (completo) anuncios.delete(clave);
      const resultado = completo
        ? { ok: true, bytes: anuncio.recibidos }
        : { ok: false, error: "cortado", bytes: anuncio.recibidos };
      bajada.resolver(resultado);
      resolver(resultado);
    });

    return { ok: true, espera };
  }

  function limpiar(codigo) {
    for (const [clave, anuncio] of anuncios) {
      if (anuncio.codigo === codigo) anuncios.delete(clave);
    }
    for (const [clave, bajada] of bajadas) {
      if (!clave.startsWith(`${codigo}:`)) continue;
      clearTimeout(bajada.reloj);
      try {
        if (!bajada.res.headersSent) bajada.res.writeHead(410, { ...bajada.headers, "Content-Type": "application/json" });
        bajada.res.end(JSON.stringify({ error: "sesion-terminada" }));
      } catch {}
      bajada.rechazar(new Error("sesion-terminada"));
      bajadas.delete(clave);
    }
  }

  return {
    anunciar,
    registrarBajada,
    registrarSubida,
    limpiar,
    activas: () => bajadas.size,
  };
}
