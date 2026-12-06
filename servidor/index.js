// Relay del Túnel en la VPS: API y WebSocket de control, sin HTML.
// Los datos viajan por HTTP en streaming; acá no se guarda nada.

import http from "node:http";
import { isIP } from "node:net";
import { pathToFileURL } from "node:url";
import { Almacen } from "./sesiones.js";
import { conectarControl } from "./control.js";
import { crearPuente } from "./transferencias.js";
import { manejarDatos } from "./datos.js";
import { limitesDesdeEntorno } from "./limites.js";

// Los mismos orígenes que el Worker actual. Si el origen no está en la lista,
// se responde con el de producción para que el navegador no reciba un CORS
// abierto por accidente.
const ORIGENES = [
  "https://choquevolqueta.com",
  // Temporal: cliente nuevo en staging para la aceptación desde el local.
  // Se puede quitar cuando el dominio real ya sirva el cliente nuevo.
  "https://tunel-web-prueba.choquevolqueta.com",
  "http://localhost:8080",
  "http://127.0.0.1:8080",
  "null", // file:// mientras se desarrolla
];

export function cors(origin) {
  return {
    "Access-Control-Allow-Origin": ORIGENES.includes(origin) ? origin : ORIGENES[0],
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Token, X-Nombre, X-Tipo, X-Id, X-Bytes, X-Desde",
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  };
}

const responderJson = (res, cuerpo, status, origin) => {
  res.writeHead(status, { "Content-Type": "application/json", ...cors(origin) });
  res.end(JSON.stringify(cuerpo));
};

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

// Solo confiamos en CF-Connecting-IP cuando el pedido llegó por loopback
// (cloudflared). Si no, todos comparten el bucket "local".
function ipDe(req) {
  const remoto = req.socket.remoteAddress ?? "";
  const cf = req.headers["cf-connecting-ip"];
  if (LOOPBACK.has(remoto) && typeof cf === "string" && isIP(cf)) return cf;
  return "local";
}

function urlDe(req) {
  try {
    return new URL(req.url ?? "/", "http://localhost");
  } catch {
    return null;
  }
}

async function leerJson(req, maximo) {
  const trozos = [];
  let total = 0;
  for await (const trozo of req) {
    total += trozo.length;
    if (total > maximo) {
      req.destroy();
      return {};
    }
    trozos.push(trozo);
  }
  if (total === 0) return {};
  try {
    return JSON.parse(Buffer.concat(trozos).toString("utf8"));
  } catch {
    return {};
  }
}

// `almacen` se inyecta desde las pruebas y desde el arranque real. Si no
// viene, se crea el Almacén con el TTL y los límites activos.
export function crearServidor({
  ttl = 1_800_000,
  almacen,
  transferencias,
  limites,
} = {}) {
  const limitesFinal = limites ?? limitesDesdeEntorno();
  const almacenFinal = almacen ?? new Almacen({ ttl, limites: limitesFinal });
  const puenteFinal =
    transferencias ?? crearPuente({ maxSimultaneas: limitesFinal.transferencias });

  const servidor = http.createServer(async (req, res) => {
    // Un cliente que corta a mitad no puede tumbar el proceso por un error
    // de stream sin listener; el pipeline y los handlers ya reportan el corte.
    res.on("error", () => {});
    req.on("error", () => {});

    const url = urlDe(req);
    const origin = req.headers.origin ?? "";
    if (!url) {
      responderJson(res, { error: "no-existe" }, 400, origin);
      return;
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204, cors(origin));
      res.end();
      return;
    }

    if (url.pathname === "/session" && req.method === "POST") {
      const cuerpo = await leerJson(req, 1024);
      const creada = almacenFinal.crear(ipDe(req), cuerpo.modo);
      if (!creada.ok) {
        const status =
          creada.error === "modo" ? 400 : creada.error === "limite" ? 429 : 503;
        responderJson(res, { error: creada.error }, status, origin);
        return;
      }
      responderJson(res, { codigo: creada.codigo, ttl }, 200, origin);
      return;
    }

    if (url.pathname.startsWith("/subir/") || url.pathname.startsWith("/bajar/")) {
      try {
        await manejarDatos(req, res, {
          almacen: almacenFinal,
          puente: puenteFinal,
          origin,
          cors,
        });
      } catch {
        if (!res.headersSent) responderJson(res, { error: "cortado" }, 409, origin);
        else res.destroy();
      }
      return;
    }

    if (url.pathname === "/health") {
      responderJson(
        res,
        {
          ok: true,
          ttl,
          sesiones: almacenFinal.vivas(),
          uptime: Math.round(process.uptime()),
        },
        200,
        origin,
      );
      return;
    }

    responderJson(res, { error: "no-existe" }, 404, origin);
  });

  // Un video de 50 MiB subiendo por 4G puede tardar más que el default de Node.
  servidor.requestTimeout = 900_000;
  servidor.headersTimeout = 90_000;

  const wss = conectarControl({
    servidor,
    almacen: almacenFinal,
    transferencias: puenteFinal,
  });
  servidor.on("close", () => {
    try {
      wss.close();
    } catch {}
  });

  const barrido = setInterval(() => {
    const cerrados = almacenFinal.barrer();
    for (const codigo of cerrados) puenteFinal.limpiar?.(codigo);
  }, 5000);
  barrido.unref?.();
  servidor.on("close", () => clearInterval(barrido));

  servidor.almacen = almacenFinal;
  servidor.transferencias = puenteFinal;
  servidor.limites = limitesFinal;

  return servidor;
}

const esPrincipal =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (esPrincipal) {
  const servidor = crearServidor({
    ttl: Number(process.env.TTL_SESION_MS ?? 1_800_000),
  });
  servidor.listen(Number(process.env.PORT ?? 8788), process.env.HOST ?? "127.0.0.1");
}
