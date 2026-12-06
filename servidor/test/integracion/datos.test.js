import { test } from "node:test";
import assert from "node:assert/strict";
import { crearServidor } from "../../index.js";

const abrir = (url) => new Promise((res, rej) => {
  const ws = new WebSocket(url);
  ws.cola = [];
  ws.esperando = [];
  ws.addEventListener("message", (e) => {
    const dato = JSON.parse(e.data);
    const siguiente = ws.esperando.shift();
    if (siguiente) siguiente(dato);
    else ws.cola.push(dato);
  });
  ws.addEventListener("open", () => res(ws));
  ws.addEventListener("error", () => rej(new Error("no abrió")));
});

const proximo = (ws) => new Promise((res) => {
  const dato = ws.cola.shift();
  if (dato) res(dato);
  else ws.esperando.push(res);
});

async function arranque() {
  const servidor = crearServidor({ ttl: 1_800_000 });
  await new Promise((r) => servidor.listen(0, "127.0.0.1", r));
  const { port } = servidor.address();
  const api = `http://127.0.0.1:${port}`;
  const { codigo } = await (await fetch(`${api}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ modo: "documentos" }),
  })).json();

  const pc = await abrir(`ws://127.0.0.1:${port}/ws/${codigo}?rol=pc&cid=pc-1`);
  const em = await abrir(`ws://127.0.0.1:${port}/ws/${codigo}?rol=emisor&cid=em-1`);

  const tokenPc = (await proximo(pc)).token;
  const tokenEm = (await proximo(em)).token;
  await proximo(pc);
  await proximo(pc);

  return { servidor, api, codigo, pc, em, tokenPc, tokenEm };
}

const subir = (api, codigo, token, bytes, { desde = 0, total = bytes.length } = {}) =>
  fetch(`${api}/subir/${codigo}`, {
    method: "POST",
    headers: {
      "X-Token": token,
      "X-Id": "r",
      "X-Nombre": "x.pdf",
      "X-Tipo": "application/pdf",
      "X-Bytes": String(total),
      "X-Desde": String(desde),
    },
    body: bytes,
  });

test("un corte a mitad se reanuda desde el byte informado", async () => {
  const { servidor, api, codigo, pc, em, tokenPc, tokenEm } = await arranque();
  const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 1, 2, 3, 4]);

  em.send(JSON.stringify({ type: "item", id: "r", nombre: "x.pdf", tipo: "application/pdf", bytes: bytes.length }));
  assert.equal((await proximo(pc)).type, "item");

  const primera = fetch(`${api}/bajar/${codigo}/r`, { headers: { "X-Token": tokenPc, "X-Desde": "0" } });
  primera.catch(() => {});
  await proximo(em); // listo

  const corte = await subir(api, codigo, tokenEm, bytes.slice(0, 4), { total: bytes.length });
  assert.equal(corte.status, 409);
  assert.equal((await corte.json()).desde, 4);

  const segunda = fetch(`${api}/bajar/${codigo}/r`, { headers: { "X-Token": tokenPc, "X-Desde": "4" } });
  await proximo(em); // listo

  const final = await subir(api, codigo, tokenEm, bytes.slice(4), { desde: 4, total: bytes.length });
  assert.equal(final.status, 200);

  const respuesta = await segunda;
  assert.equal(respuesta.status, 200);
  assert.deepEqual(new Uint8Array(await respuesta.arrayBuffer()), bytes.slice(4));

  pc.close();
  em.close();
  servidor.close();
});

test("el mismo cid reconecta y otro cid recibe 4001", async () => {
  const servidor = crearServidor({ ttl: 1_800_000 });
  await new Promise((r) => servidor.listen(0, "127.0.0.1", r));
  const { port } = servidor.address();
  const { codigo } = await (await fetch(`http://127.0.0.1:${port}/session`, { method: "POST" })).json();

  const uno = await abrir(`ws://127.0.0.1:${port}/ws/${codigo}?rol=emisor&cid=em-1`);
  const token1 = (await proximo(uno)).token;
  const dos = await abrir(`ws://127.0.0.1:${port}/ws/${codigo}?rol=emisor&cid=em-1`);
  const token2 = (await proximo(dos)).token;
  assert.equal(token2, token1, "el token no rota al reconectar");

  const tres = new WebSocket(`ws://127.0.0.1:${port}/ws/${codigo}?rol=emisor&cid=em-2`);
  const cierre = await new Promise((resolver, rechazar) => {
    tres.addEventListener("close", (evento) => resolver(evento.code), { once: true });
    tres.addEventListener("error", () => {});
    setTimeout(() => rechazar(new Error("no cerró")), 2000);
  });
  assert.equal(cierre, 4001);

  dos.close();
  servidor.close();
});
