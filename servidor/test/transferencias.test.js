import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import { crearPuente } from "../transferencias.js";

const descarga = (trozos) => {
  const salida = new Writable({
    write(trozo, _codificacion, siguiente) {
      trozos.push(Buffer.from(trozo));
      siguiente();
    },
  });
  salida.writeHead = (status, headers) => {
    salida.status = status;
    salida.headers = headers;
  };
  return salida;
};

test("la bajada espera la subida y los bytes llegan idénticos", async () => {
  const puente = crearPuente({ esperaBajadaMs: 1000 });
  const trozos = [];
  const res = descarga(trozos);

  assert.deepEqual(
    puente.anunciar({ codigo: "AAA", id: "a", nombre: "x.pdf", tipo: "application/pdf", bytes: 5 }),
    { ok: true },
  );

  const bajada = puente.registrarBajada({ codigo: "AAA", id: "a", desde: 0, res, headers: {} });
  assert.equal(bajada.ok, true);

  const req = new PassThrough();
  const subida = puente.registrarSubida({ codigo: "AAA", id: "a", desde: 0, total: 5, req });
  assert.equal(subida.ok, true);

  req.end(Buffer.from("12345"));

  assert.deepEqual(await bajada.espera, { ok: true, bytes: 5 });
  assert.deepEqual(await subida.espera, { ok: true, bytes: 5 });
  assert.deepEqual(Buffer.concat(trozos), Buffer.from("12345"));
  assert.equal(res.status, 200);
  assert.equal(res.headers["Content-Length"], "5");
});

test("una subida sin bajada devuelve sin-pc", () => {
  const puente = crearPuente();
  puente.anunciar({ codigo: "AAA", id: "a", nombre: "x.pdf", tipo: "application/pdf", bytes: 3 });
  const r = puente.registrarSubida({ codigo: "AAA", id: "a", desde: 0, total: 3, req: new PassThrough() });
  assert.deepEqual(r, { ok: false, error: "sin-pc" });
});

test("una bajada que no empieza en los bytes recibidos devuelve rango", () => {
  const puente = crearPuente();
  puente.anunciar({ codigo: "AAA", id: "a", nombre: "x.pdf", tipo: "application/pdf", bytes: 5 });
  const r = puente.registrarBajada({ codigo: "AAA", id: "a", desde: 1, res: descarga([]), headers: {} });
  assert.deepEqual(r, { ok: false, error: "rango", recibidos: 0 });
});

test("corta cuando se llega al máximo de transferencias", () => {
  const puente = crearPuente({ maxSimultaneas: 1, esperaBajadaMs: 20 });
  puente.anunciar({ codigo: "AAA", id: "a", nombre: "a.pdf", tipo: "application/pdf", bytes: 3 });
  puente.anunciar({ codigo: "AAA", id: "b", nombre: "b.pdf", tipo: "application/pdf", bytes: 3 });

  const primera = puente.registrarBajada({ codigo: "AAA", id: "a", desde: 0, res: descarga([]), headers: {} });
  assert.equal(primera.ok, true);
  primera.espera.catch(() => {});

  const segunda = puente.registrarBajada({ codigo: "AAA", id: "b", desde: 0, res: descarga([]), headers: {} });
  assert.deepEqual(segunda, { ok: false, error: "capacidad" });
});
