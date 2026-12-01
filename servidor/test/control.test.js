import { test } from "node:test";
import assert from "node:assert/strict";
import { crearServidor } from "../index.js";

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

test("crea sesión sin cuerpo y con modo documentos", async () => {
  const servidor = crearServidor({ ttl: 1_800_000 });
  await new Promise((r) => servidor.listen(0, "127.0.0.1", r));
  const { port } = servidor.address();

  const sinCuerpo = await fetch(`http://127.0.0.1:${port}/session`, { method: "POST" });
  assert.equal(sinCuerpo.status, 200);
  assert.equal((await sinCuerpo.json()).codigo.length, 8);

  const docs = await fetch(`http://127.0.0.1:${port}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ modo: "documentos" }),
  });
  assert.equal(docs.status, 200);

  servidor.close();
});

test("la PC y el emisor reciben bienvenida y estado", async () => {
  const servidor = crearServidor({ ttl: 1_800_000 });
  await new Promise((r) => servidor.listen(0, "127.0.0.1", r));
  const { port } = servidor.address();
  const { codigo } = await (await fetch(`http://127.0.0.1:${port}/session`, { method: "POST" })).json();

  const pc = await abrir(`ws://127.0.0.1:${port}/ws/${codigo}?rol=pc&cid=pc-1`);
  const em = await abrir(`ws://127.0.0.1:${port}/ws/${codigo}?rol=emisor&cid=em-1`);

  assert.equal((await proximo(pc)).type, "bienvenida");
  assert.equal((await proximo(em)).type, "bienvenida");
  assert.equal((await proximo(pc)).type, "estado");

  pc.close();
  em.close();
  servidor.close();
});

test("item, listo e item-ok viajan por el control", async () => {
  const servidor = crearServidor({ ttl: 1_800_000 });
  await new Promise((r) => servidor.listen(0, "127.0.0.1", r));
  const { port } = servidor.address();
  const { codigo } = await (await fetch(`http://127.0.0.1:${port}/session`, { method: "POST" })).json();

  const pc = await abrir(`ws://127.0.0.1:${port}/ws/${codigo}?rol=pc&cid=pc-1`);
  const em = await abrir(`ws://127.0.0.1:${port}/ws/${codigo}?rol=emisor&cid=em-1`);

  await proximo(pc); // bienvenida
  await proximo(em); // bienvenida
  await proximo(pc); // estado: emisor false
  await proximo(pc); // estado: emisor true

  em.send(JSON.stringify({ type: "item", id: "a", nombre: "x.pdf", tipo: "application/pdf", bytes: 3 }));
  assert.equal((await proximo(pc)).type, "item");

  pc.send(JSON.stringify({ type: "item-ok", id: "a" }));
  assert.deepEqual(await proximo(em), { type: "item-ok", id: "a" });

  pc.close();
  em.close();
  servidor.close();
});
