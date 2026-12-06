import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { crearServidor } from "../index.js";

test("/health responde TTL, sesiones y uptime", async () => {
  const servidor = crearServidor({ ttl: 1800000 });
  await new Promise((r) => servidor.listen(0, "127.0.0.1", r));
  const { port } = servidor.address();

  const respuesta = await fetch(`http://127.0.0.1:${port}/health`);
  const cuerpo = await respuesta.json();

  assert.equal(respuesta.status, 200);
  assert.equal(cuerpo.ok, true);
  assert.equal(cuerpo.ttl, 1800000);
  assert.equal(cuerpo.sesiones, 0);
  assert.equal(typeof cuerpo.uptime, "number");

  servidor.close();
});

test("un request-target inválido responde 400 y no tumba el proceso", async () => {
  const servidor = crearServidor({ ttl: 1_800_000 });
  await new Promise((r) => servidor.listen(0, "127.0.0.1", r));
  const { port } = servidor.address();

  const status = await new Promise((resolver, rechazar) => {
    const pedido = http.request(
      { host: "127.0.0.1", port, path: "//", method: "GET" },
      (respuesta) => {
        respuesta.resume();
        resolver(respuesta.statusCode);
      },
    );
    pedido.on("error", rechazar);
    pedido.end();
  });

  assert.equal(status, 400);
  servidor.close();
});

test("el preflight permite X-Tipo", async () => {
  const servidor = crearServidor({ ttl: 1_800_000 });
  await new Promise((r) => servidor.listen(0, "127.0.0.1", r));
  const { port } = servidor.address();

  const respuesta = await fetch(`http://127.0.0.1:${port}/subir/ABCDEFGH`, {
    method: "OPTIONS",
    headers: {
      Origin: "https://choquevolqueta.com",
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "x-tipo,x-token",
    },
  });

  assert.equal(respuesta.status, 204);
  assert.match(
    (respuesta.headers.get("access-control-allow-headers") ?? "").toLowerCase(),
    /x-tipo/,
  );
  servidor.close();
});

test("el origen de staging está permitido para la aceptación", async () => {
  const servidor = crearServidor({ ttl: 1_800_000 });
  await new Promise((r) => servidor.listen(0, "127.0.0.1", r));
  const { port } = servidor.address();

  const respuesta = await fetch(`http://127.0.0.1:${port}/health`, {
    headers: { Origin: "https://tunel-web-prueba.choquevolqueta.com" },
  });

  assert.equal(
    respuesta.headers.get("access-control-allow-origin"),
    "https://tunel-web-prueba.choquevolqueta.com",
  );
  servidor.close();
});

test("/health permite el origen del sitio y rechaza otro", async () => {
  const servidor = crearServidor({ ttl: 1800000 });
  await new Promise((r) => servidor.listen(0, "127.0.0.1", r));
  const { port } = servidor.address();

  const propio = await fetch(`http://127.0.0.1:${port}/health`, {
    headers: { Origin: "https://choquevolqueta.com" },
  });
  const ajeno = await fetch(`http://127.0.0.1:${port}/health`, {
    headers: { Origin: "https://ejemplo.com" },
  });

  assert.equal(propio.headers.get("access-control-allow-origin"), "https://choquevolqueta.com");
  assert.equal(ajeno.headers.get("access-control-allow-origin"), "https://choquevolqueta.com");
  assert.equal(ajeno.headers.get("vary"), "Origin");

  servidor.close();
});
