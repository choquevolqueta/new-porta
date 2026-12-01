// Límites del relay: sesiones nuevas por IP/hora, sesiones vivas y
// transferencias simultáneas. Puro: recibe el mapa y el reloj.

export const LIMITES = {
  horaIp: 300,
  vivasIp: 150,
  vivasTotal: 400,
  transferencias: 20,
  ventanaMs: 3_600_000,
};

export function permitirCreacion(mapa, ip, ahora, vivas, limites = LIMITES) {
  if (vivas.porIp >= limites.vivasIp || vivas.total >= limites.vivasTotal) {
    return { ok: false, error: "capacidad" };
  }

  const entrada = mapa.get(ip);
  if (!entrada || ahora - entrada.ventana >= limites.ventanaMs) {
    mapa.set(ip, { ventana: ahora, cuenta: 1 });
    return { ok: true };
  }

  if (entrada.cuenta < limites.horaIp) {
    entrada.cuenta += 1;
    return { ok: true };
  }

  return { ok: false, error: "limite" };
}

const positivo = (valor, defecto) => {
  const n = Number(valor);
  return Number.isFinite(n) && n > 0 ? n : defecto;
};

export function limitesDesdeEntorno(env = process.env) {
  return {
    ...LIMITES,
    horaIp: positivo(env.LIMITE_HORA_IP, LIMITES.horaIp),
    vivasIp: positivo(env.LIMITE_VIVAS_IP, LIMITES.vivasIp),
    vivasTotal: positivo(env.LIMITE_VIVAS_TOTAL, LIMITES.vivasTotal),
    transferencias: positivo(env.LIMITE_TRANSFERENCIAS, LIMITES.transferencias),
  };
}
