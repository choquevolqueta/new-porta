// Entradas y salidas de datos: el celular sube por POST /subir y la PC baja
// por GET /bajar. La validación de tipo/tope vive acá; el puente hace el pipe.

import { Readable } from "node:stream";
import { FIRMAS, BYTES_DE_FIRMA, MAX_ARCHIVO_BYTES } from "../worker/src/archivo.js";
import { normalizarCodigo } from "../worker/src/sesion.js";

const MAX_FOTO_BYTES = 5 * 1024 * 1024;
const TOPES = {
  fotos: MAX_FOTO_BYTES,
  documentos: MAX_ARCHIVO_BYTES,
};

const responder = (res, status, cuerpo, headers) => {
  if (res.headersSent) return;
  res.writeHead(status, { ...headers, "Content-Type": "application/json" });
  res.end(JSON.stringify(cuerpo));
};

const enviar = (socket, mensaje) => {
  if (!socket || socket.readyState !== 1) return false;
  try {
    socket.send(JSON.stringify(mensaje));
    return true;
  } catch {
    return false;
  }
};

function leerPrimeros(req, cantidad) {
  return new Promise((resolver, rechazar) => {
    const trozos = [];
    let total = 0;
    let terminado = false;

    const limpiar = () => {
      req.off("data", alDato);
      req.off("end", alFin);
      req.off("error", alError);
    };
    const alDato = (trozo) => {
      if (terminado) return;
      trozos.push(trozo);
      total += trozo.length;
      if (total >= cantidad) {
        terminado = true;
        req.pause();
        limpiar();
        resolver(Buffer.concat(trozos));
      }
    };
    const alFin = () => {
      if (terminado) return;
      terminado = true;
      limpiar();
      resolver(Buffer.concat(trozos));
    };
    const alError = (fallo) => {
      if (terminado) return;
      terminado = true;
      limpiar();
      rechazar(fallo);
    };

    req.on("data", alDato);
    req.on("end", alFin);
    req.on("error", alError);
  });
}

const cuerpoConPrimeros = (primeros, req) =>
  Readable.from((async function* () {
    if (primeros.length) yield primeros;
    for await (const trozo of req) yield trozo;
  })());

function validarArchivo({ sesion, tipo, total, desde, primeros }) {
  const tope = TOPES[sesion.modo] ?? 0;
  const firma = FIRMAS[sesion.modo]?.[tipo];
  if (!firma) return { ok: false, error: "tipo" };
  if (!Number.isInteger(total) || total <= 0) return { ok: false, error: "vacio" };
  if (total > tope) return { ok: false, error: "grande" };

  if (desde === 0) {
    const necesario = firma.desde + firma.bytes.length;
    if (!primeros || primeros.length < necesario) return { ok: false, error: "tipo" };
    if (firma.bytes.some((byte, i) => primeros[firma.desde + i] !== byte)) {
      return { ok: false, error: "tipo" };
    }
  }
  return { ok: true };
}

const nombreDe = (valor) => {
  const crudo = typeof valor === "string" && valor ? valor : "archivo";
  try {
    return decodeURIComponent(crudo).slice(0, 255);
  } catch {
    return crudo.slice(0, 255);
  }
};

export async function manejarDatos(req, res, { almacen, puente, origin, cors }) {
  const url = new URL(req.url ?? "/", "http://localhost");
  const headers = cors(origin);

  const subida = url.pathname.match(/^\/subir\/([^/]+)$/);
  if (subida && req.method === "POST") {
    const codigo = normalizarCodigo(decodeURIComponent(subida[1]));
    const sesion = codigo.length === 8 ? almacen.obtener(codigo) : null;
    if (!sesion) {
      responder(res, 404, { error: "sin-sesion" }, headers);
      return;
    }
    if (!sesion.tokenEmisor || req.headers["x-token"] !== sesion.tokenEmisor) {
      responder(res, 409, { error: "sin-token" }, headers);
      return;
    }

    const id = req.headers["x-id"];
    const tipo = req.headers["x-tipo"] || req.headers["content-type"];
    const total = Number(req.headers["x-bytes"]);
    const desde = Number(req.headers["x-desde"] ?? 0);
    const nombre = nombreDe(req.headers["x-nombre"]);

    if (typeof id !== "string" || !id || id.length > 64) {
      responder(res, 400, { error: "datos" }, headers);
      return;
    }
    if (typeof tipo !== "string" || !tipo) {
      responder(res, 415, { error: "tipo" }, headers);
      return;
    }
    if (!Number.isInteger(desde) || desde < 0) {
      responder(res, 416, { error: "rango" }, headers);
      return;
    }

    let primeros;
    try {
      primeros = await leerPrimeros(req, BYTES_DE_FIRMA);
    } catch {
      responder(res, 400, { error: "datos" }, headers);
      return;
    }

    const validacion = validarArchivo({ sesion, tipo, total, desde, primeros });
    if (!validacion.ok) {
      const status = validacion.error === "grande" ? 413 : validacion.error === "tipo" ? 415 : 400;
      responder(res, status, { error: validacion.error }, headers);
      return;
    }

    const cuenta = almacen.contarArchivo(sesion, id);
    if (!cuenta.ok) {
      responder(res, 429, { error: cuenta.error }, headers);
      return;
    }

    const cuerpo = cuerpoConPrimeros(primeros, req);
    const inicio = puente.registrarSubida({ codigo, id, desde, total, req: cuerpo });
    if (!inicio.ok) {
      const status =
        inicio.error === "sin-anuncio" ? 404 :
        inicio.error === "sin-pc" ? 409 :
        inicio.error === "rango" ? 416 : 409;
      responder(res, status, {
        error: inicio.error,
        ...(Number.isFinite(inicio.recibidos) ? { desde: inicio.recibidos } : {}),
      }, headers);
      cuerpo.destroy();
      return;
    }

    let resultado;
    try {
      resultado = await inicio.espera;
    } catch {
      responder(res, 409, { error: "cortado" }, headers);
      return;
    }
    if (!resultado.ok) {
      responder(res, 409, { error: resultado.error, desde: resultado.bytes }, headers);
      return;
    }
    responder(res, 200, { ok: true, id }, headers);
    return;
  }

  const bajada = url.pathname.match(/^\/bajar\/([^/]+)\/([^/]+)$/);
  if (bajada && req.method === "GET") {
    const codigo = normalizarCodigo(decodeURIComponent(bajada[1]));
    const id = decodeURIComponent(bajada[2]);
    const sesion = codigo.length === 8 ? almacen.obtener(codigo) : null;
    if (!sesion) {
      responder(res, 404, { error: "sin-sesion" }, headers);
      return;
    }
    if (!sesion.tokenPc || req.headers["x-token"] !== sesion.tokenPc) {
      responder(res, 409, { error: "sin-token" }, headers);
      return;
    }

    const desde = Number(req.headers["x-desde"] ?? 0);
    if (!Number.isInteger(desde) || desde < 0) {
      responder(res, 416, { error: "rango" }, headers);
      return;
    }

    const inicio = puente.registrarBajada({ codigo, id, desde, res, headers });
    if (!inicio.ok) {
      const status =
        inicio.error === "sin-anuncio" ? 404 :
        inicio.error === "rango" ? 416 :
        inicio.error === "capacidad" ? 429 : 409;
      responder(res, status, {
        error: inicio.error,
        ...(Number.isFinite(inicio.recibidos) ? { recibidos: inicio.recibidos } : {}),
      }, headers);
      return;
    }

    enviar(sesion.emisor, { type: "listo", id });
    try {
      await inicio.espera;
    } catch {
      // La respuesta ya la cerró el pipeline o el navegador.
    }
    return;
  }

  responder(res, 404, { error: "no-existe" }, headers);
}
