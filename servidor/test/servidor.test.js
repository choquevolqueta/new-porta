import { test } from "node:test";
import assert from "node:assert/strict";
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
