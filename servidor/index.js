// Relay del Túnel en la VPS: API y WebSocket de control, sin HTML.
// Los datos viajan por HTTP en streaming; acá no se guarda nada.

import http from "node:http";
import { pathToFileURL } from "node:url";
import { Almacen } from "./sesiones.js";
import { limitesDesdeEntorno } from "./limites.js";

// Los mismos orígenes que el Worker actual. Si el origen no está en la lista,
// se responde con el de producción para que el navegador no reciba un CORS
// abierto por accidente.
const ORIGENES = [
  "https://choquevolqueta.com",
  "http://localhost:8080",
  "http://127.0.0.1:8080",
  "null", // file:// mientras se desarrolla
];

export function cors(origin) {
  return {
    "Access-Control-Allow-Origin": ORIGENES.includes(origin) ? origin : ORIGENES[0],
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Token, X-Nombre, X-Id, X-Bytes, X-Desde",
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  };
}

const responderJson = (res, cuerpo, status, origin) => {
  res.writeHead(status, { "Content-Type": "application/json", ...cors(origin) });
  res.end(JSON.stringify(cuerpo));
};

// `almacen` se inyecta desde las pruebas y desde el arranque real. Hasta que
// exista el Almacén (Task 3), el default mantiene /health en cero.
export function crearServidor({
  ttl = 1_800_000,
  almacen,
  transferencias,
  limites,
} = {}) {
  const limitesFinal = limites ?? limitesDesdeEntorno();
  const almacenFinal = almacen ?? new Almacen({ ttl, limites: limitesFinal });

  const servidor = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const origin = req.headers.origin ?? "";

    if (req.method === "OPTIONS") {
      res.writeHead(204, cors(origin));
      res.end();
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

  // Referencias para las próximas tareas; todavía no se usan acá.
  servidor.almacen = almacenFinal;
  servidor.transferencias = transferencias;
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
