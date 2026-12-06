import { test } from "node:test";
import assert from "node:assert/strict";
import { permitirCreacion, LIMITES, limitesDesdeEntorno } from "../limites.js";

const T0 = 1_800_000_000_000;
const LIBRE = { total: 0, porIp: 0 };

test("deja pasar mientras no se pasa del tope por hora", () => {
  const mapa = new Map();
  for (let i = 0; i < LIMITES.horaIp; i++) {
    assert.deepEqual(permitirCreacion(mapa, "1.1.1.1", T0, LIBRE), { ok: true });
  }
  assert.deepEqual(permitirCreacion(mapa, "1.1.1.1", T0, LIBRE), { ok: false, error: "limite" });
});

test("un rechazo no consume cupo de la ventana", () => {
  const mapa = new Map();
  for (let i = 0; i < LIMITES.horaIp; i++) permitirCreacion(mapa, "1.1.1.1", T0, LIBRE);
  permitirCreacion(mapa, "1.1.1.1", T0, LIBRE);
  assert.equal(mapa.get("1.1.1.1").cuenta, LIMITES.horaIp);
});

test("la ventana se renueva a la hora", () => {
  const mapa = new Map();
  for (let i = 0; i < LIMITES.horaIp; i++) permitirCreacion(mapa, "1.1.1.1", T0, LIBRE);
  assert.deepEqual(permitirCreacion(mapa, "1.1.1.1", T0 + LIMITES.ventanaMs, LIBRE), { ok: true });
});

test("cada IP tiene su propio cupo", () => {
  const mapa = new Map();
  for (let i = 0; i < LIMITES.horaIp; i++) permitirCreacion(mapa, "1.1.1.1", T0, LIBRE);
  assert.deepEqual(permitirCreacion(mapa, "2.2.2.2", T0, LIBRE), { ok: true });
});

test("corta por sesiones vivas de la IP y del total", () => {
  const mapa = new Map();
  assert.deepEqual(
    permitirCreacion(mapa, "1.1.1.1", T0, { total: 1, porIp: LIMITES.vivasIp }),
    { ok: false, error: "capacidad" },
  );
  assert.deepEqual(
    permitirCreacion(mapa, "1.1.1.1", T0, { total: LIMITES.vivasTotal, porIp: 1 }),
    { ok: false, error: "capacidad" },
  );
});

test("el entorno puede bajar los topes, incluidas las transferencias", () => {
  const limites = limitesDesdeEntorno({
    LIMITE_VIVAS_TOTAL: "7",
    LIMITE_HORA_IP: "9",
    LIMITE_TRANSFERENCIAS: "11",
  });
  assert.equal(limites.vivasTotal, 7);
  assert.equal(limites.horaIp, 9);
  assert.equal(limites.transferencias, 11);
  assert.equal(limites.vivasIp, LIMITES.vivasIp);
});
