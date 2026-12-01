// Sesiones del relay VPS-only. El estado vive solo en memoria: código, modo,
// tokens, sockets, cids y los ids de archivos. Los bytes no pasan por acá.

import { randomBytes } from "node:crypto";
import { crearSesion, estaExpirada, generarCodigo } from "../worker/src/sesion.js";
import { MODO_POR_DEFECTO, modoValido } from "../worker/src/archivo.js";
import { permitirCreacion, LIMITES } from "./limites.js";

const ESPERA_PONG_MS = 60_000;
const MAX_ARCHIVOS = 20;

const nuevoToken = () => randomBytes(16).toString("hex");

export class Almacen {
  constructor({ ttl = 1_800_000, limites = LIMITES, ahora = Date.now } = {}) {
    this.ttl = ttl;
    this.limites = limites;
    this.ahora = ahora;
    this.sesiones = new Map();
    this.creaciones = new Map();
  }

  crear(ip, modo = MODO_POR_DEFECTO) {
    if (!modoValido(modo)) return { ok: false, error: "modo" };

    const ahora = this.ahora();
    const vivas = { total: this.sesiones.size, porIp: this.vivasDe(ip) };
    const permiso = permitirCreacion(this.creaciones, ip, ahora, vivas, this.limites);
    if (!permiso.ok) return permiso;

    let codigo;
    do {
      codigo = generarCodigo();
    } while (this.sesiones.has(codigo));

    const sesion = crearSesion(ahora, codigo, this.ttl);
    Object.assign(sesion, {
      modo,
      ip,
      pc: null,
      emisor: null,
      tokenPc: null,
      tokenEmisor: null,
      cids: { pc: null, emisor: null },
      ultimoPong: { pc: 0, emisor: 0 },
      archivos: new Set(),
    });

    this.sesiones.set(codigo, sesion);
    return { ok: true, codigo };
  }

  obtener(codigo) {
    const sesion = this.sesiones.get(codigo);
    if (!sesion) return null;
    if (estaExpirada(sesion, this.ahora(), this.ttl)) return null;
    return sesion;
  }

  borrar(codigo) {
    this.sesiones.delete(codigo);
  }

  vivas() {
    return this.sesiones.size;
  }

  vivasDe(ip) {
    let total = 0;
    for (const sesion of this.sesiones.values()) {
      if (sesion.ip === ip) total += 1;
    }
    return total;
  }

  barrer(ahora = this.ahora()) {
    const cerrados = [];
    for (const [codigo, sesion] of this.sesiones) {
      if (!estaExpirada(sesion, ahora, this.ttl)) continue;
      for (const socket of [sesion.pc, sesion.emisor]) {
        try {
          socket?.close?.(4002, "expirada");
        } catch {}
      }
      this.sesiones.delete(codigo);
      cerrados.push(codigo);
    }

    // El mapa de creación por IP también envejece; si no, crece para siempre.
    for (const [ip, entrada] of this.creaciones) {
      if (ahora - entrada.ventana >= this.limites.ventanaMs) this.creaciones.delete(ip);
    }

    return cerrados;
  }

  tocar(sesion, ahora = this.ahora()) {
    sesion.ultimaActividad = ahora;
  }

  tokenDe(sesion, rol) {
    const campo = rol === "pc" ? "tokenPc" : "tokenEmisor";
    if (!sesion[campo]) sesion[campo] = nuevoToken();
    return sesion[campo];
  }

  conectarRol(sesion, rol, cid, socket, ahora = this.ahora()) {
    const actual = sesion[rol];
    const cidActual = sesion.cids[rol];
    const ultimoPong = sesion.ultimoPong[rol] ?? 0;

    if (actual && cidActual === cid) {
      try {
        actual.close?.(4004, "reemplazado");
      } catch {}
      sesion[rol] = socket;
      sesion.cids[rol] = cid;
      sesion.ultimoPong[rol] = ahora;
      return { ok: true, token: this.tokenDe(sesion, rol), reemplazado: true };
    }

    if (actual && ahora - ultimoPong <= ESPERA_PONG_MS) {
      return { ok: false, codigo: 4001, motivo: "ocupado" };
    }

    if (actual) {
      try {
        actual.close?.(4004, "reemplazado");
      } catch {}
    }

    sesion[rol] = socket;
    sesion.cids[rol] = cid;
    sesion.ultimoPong[rol] = ahora;
    return { ok: true, token: this.tokenDe(sesion, rol), reemplazado: Boolean(actual) };
  }

  soltarRol(sesion, rol, socket) {
    if (sesion[rol] !== socket) return;
    sesion[rol] = null;
  }

  contarArchivo(sesion, id) {
    if (sesion.archivos.has(id)) return { ok: true };
    if (sesion.archivos.size >= MAX_ARCHIVOS) return { ok: false, error: "limite" };
    sesion.archivos.add(id);
    return { ok: true };
  }
}
