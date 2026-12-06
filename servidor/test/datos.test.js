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

async function servidorYTokens() {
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

  const bienvenidaPc = await proximo(pc);
  const bienvenidaEm = await proximo(em);
  await proximo(pc);
  await proximo(pc);

  return {
    servidor,
    api,
    codigo,
    pc,
    em,
    tokenPc: bienvenidaPc.token,
    tokenEm: bienvenidaEm.token,
  };
}

test("un archivo viaja por http y llega idéntico", async () => {
  const { servidor, api, codigo, pc, em, tokenPc, tokenEm } = await servidorYTokens();
  const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a]);

  em.send(JSON.stringify({ type: "item", id: "a", nombre: "x.pdf", tipo: "application/pdf", bytes: bytes.length }));
  assert.equal((await proximo(pc)).type, "item");

  const bajada = fetch(`${api}/bajar/${codigo}/a`, {
    headers: { "X-Token": tokenPc, "X-Desde": "0" },
  });
  await proximo(em); // listo

  const subida = await fetch(`${api}/subir/${codigo}`, {
    method: "POST",
    headers: {
      "X-Token": tokenEm,
      "X-Id": "a",
      "X-Nombre": "x.pdf",
      "X-Tipo": "application/pdf",
      "X-Bytes": String(bytes.length),
      "X-Desde": "0",
    },
    body: bytes,
  });

  assert.equal(subida.status, 200);
  const respuesta = await bajada;
  assert.equal(respuesta.status, 200);
  assert.equal(respuesta.headers.get("content-type"), "application/pdf");
  assert.equal(respuesta.headers.get("x-content-type-options"), "nosniff");
  assert.match(respuesta.headers.get("content-disposition") ?? "", /attachment/);
  assert.deepEqual(new Uint8Array(await respuesta.arrayBuffer()), bytes);

  pc.close();
  em.close();
  servidor.close();
});

test("sin token, /subir responde 409", async () => {
  const { servidor, api, codigo, pc, em } = await servidorYTokens();
  const r = await fetch(`${api}/subir/${codigo}`, {
    method: "POST",
    headers: { "X-Id": "a", "X-Bytes": "3" },
    body: new Uint8Array([1, 2, 3]),
  });
  assert.equal(r.status, 409);
  pc.close();
  em.close();
  servidor.close();
});

test("un tipo fuera de la lista responde 415", async () => {
  const { servidor, api, codigo, pc, em, tokenEm } = await servidorYTokens();
  const bytes = new Uint8Array([0x4d, 0x5a, 0x00, 0x00]);

  const r = await fetch(`${api}/subir/${codigo}`, {
    method: "POST",
    headers: {
      "X-Token": tokenEm,
      "X-Id": "a",
      "X-Nombre": "x.exe",
      "X-Tipo": "application/x-msdownload",
      "X-Bytes": String(bytes.length),
      "X-Desde": "0",
    },
    body: bytes,
  });
  assert.equal(r.status, 415);
  pc.close();
  em.close();
  servidor.close();
});
