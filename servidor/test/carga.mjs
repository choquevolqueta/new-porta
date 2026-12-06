// Prueba de carga del relay VPS-only: N pares (PC + celular) a la vez.
// Cada par crea sesión, anuncia un JPEG de 1 MiB, la PC lo baja y el celular
// lo sube; se comparan los bytes.
//
//   CARGA_API=http://127.0.0.1:8788 node test/carga.mjs 100

const API = process.env.CARGA_API ?? "http://127.0.0.1:8788";
const WS = API.replace(/^http/, "ws");
const PARES = Number(process.argv[2] ?? 5);

const base = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCABAAEADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAYI/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAAABEQIRAD8AnQCOaRAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAf//Z",
  "base64",
);
const CUERPO = Buffer.concat([base, Buffer.alloc(1024 * 1024 - base.length, 0x20)]);

const ahora = () => performance.now();

function abrir(ruta) {
  return new Promise((resolver, rechazar) => {
    const ws = new WebSocket(`${WS}${ruta}`);
    ws.cola = [];
    ws.esperando = [];
    ws.addEventListener("message", (evento) => {
      const dato = JSON.parse(evento.data);
      const siguiente = ws.esperando.shift();
      if (siguiente) siguiente(dato);
      else ws.cola.push(dato);
    });
    ws.addEventListener("open", () => resolver(ws));
    ws.addEventListener("error", () => rechazar(new Error(`no abrió ${ruta}`)));
  });
}

function esperarTipo(ws, tipo, ms = 30000) {
  const buscar = (dato) => dato.type === tipo;
  const ya = ws.cola.findIndex(buscar);
  if (ya >= 0) return Promise.resolve(ws.cola.splice(ya, 1)[0]);

  return new Promise((resolver, rechazar) => {
    const reloj = setTimeout(() => rechazar(new Error(`no llegó ${tipo} en ${ms} ms`)), ms);
    const atender = (dato) => {
      if (!buscar(dato)) {
        ws.esperando.push(atender);
        return;
      }
      clearTimeout(reloj);
      resolver(dato);
    };
    ws.esperando.push(atender);
  });
}

async function unPar(n) {
  const marcas = {};
  let t = ahora();

  const respuesta = await fetch(`${API}/session`, { method: "POST" });
  const { codigo } = await respuesta.json();
  marcas.sesion = Math.round(ahora() - t);

  t = ahora();
  const pc = await abrir(`/ws/${codigo}?rol=pc&cid=pc-${n}`);
  const em = await abrir(`/ws/${codigo}?rol=emisor&cid=em-${n}`);
  marcas.ws = Math.round(ahora() - t);

  const tokenPc = (await esperarTipo(pc, "bienvenida")).token;
  const tokenEm = (await esperarTipo(em, "bienvenida")).token;
  await esperarTipo(pc, "estado");

  const id = `carga-${n}`;
  em.send(JSON.stringify({ type: "item", id, nombre: "x.jpg", tipo: "image/jpeg", bytes: CUERPO.length }));
  await esperarTipo(pc, "item");

  // Se empieza a leer la bajada ya: si no, el server queda esperando a que
  // la PC consuma y la subida no avanza.
  const bajada = fetch(`${API}/bajar/${codigo}/${id}`, {
    headers: { "X-Token": tokenPc, "X-Desde": "0" },
  }).then(async (respuesta) => ({
    respuesta,
    bytes: Buffer.from(await respuesta.arrayBuffer()),
  }));
  await esperarTipo(em, "listo");

  t = ahora();
  const subida = await fetch(`${API}/subir/${codigo}`, {
    method: "POST",
    headers: {
      "X-Token": tokenEm,
      "X-Id": id,
      "X-Nombre": "x.jpg",
      "X-Tipo": "image/jpeg",
      "X-Bytes": String(CUERPO.length),
      "X-Desde": "0",
    },
    body: CUERPO,
  });
  const cuerpo = await subida.json().catch(() => ({}));
  marcas.subida = Math.round(ahora() - t);

  t = ahora();
  const { respuesta: respuestaBajada, bytes } = await bajada;
  marcas.entrega = Math.round(ahora() - t);

  const igual = bytes.length === CUERPO.length && bytes.equals(CUERPO);
  pc.close(1000);
  em.close(1000);

  return {
    par: n,
    codigo,
    ok: subida.ok && respuestaBajada.ok && igual,
    status: subida.status,
    bytes: bytes.length,
    igual,
    error: cuerpo.error,
    marcas,
  };
}

const arranque = ahora();
const resultados = await Promise.all(
  Array.from({ length: PARES }, (_, i) =>
    unPar(i + 1).catch((e) => ({ par: i + 1, ok: false, fallo: String(e.message) })),
  ),
);
const total = Math.round(ahora() - arranque);

const conTiempos = resultados.filter((r) => r.marcas);
const maximo = (clave) =>
  conTiempos.length ? Math.max(...conTiempos.map((r) => r.marcas[clave])) : null;

console.log(JSON.stringify({
  pares: PARES,
  ok: resultados.filter((r) => r.ok).length,
  fallos: resultados.filter((r) => !r.ok),
  segundosTotales: (total / 1000).toFixed(1),
  peorCasoMs: {
    sesion: maximo("sesion"),
    ws: maximo("ws"),
    subida: maximo("subida"),
    entrega: maximo("entrega"),
  },
  detalle: resultados.map((r) => ({
    par: r.par,
    ok: r.ok,
    codigo: r.codigo,
    error: r.error,
    fallo: r.fallo,
    marcas: r.marcas,
  })),
}, null, 1));

process.exitCode = resultados.every((r) => r.ok) ? 0 : 1;
