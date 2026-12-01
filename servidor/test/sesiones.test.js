import { test } from "node:test";
import assert from "node:assert/strict";
import { Almacen } from "../sesiones.js";
import { LIMITES } from "../limites.js";

const T0 = 1_800_000_000_000;
const reloj = (t = T0) => {
  const f = () => t;
  f.mover = (ms) => { t += ms; };
  return f;
};
const socket = (cierres) => ({ close: (codigo) => cierres.push(codigo) });

test("crea una sesión de 8 caracteres, guarda el modo y dura 30 min", () => {
  const ahora = reloj();
  const almacen = new Almacen({ ttl: 1_800_000, ahora });
  const creada = almacen.crear("1.1.1.1", "documentos");

  assert.equal(creada.ok, true);
  assert.equal(creada.codigo.length, 8);
  assert.equal(almacen.obtener(creada.codigo).modo, "documentos");

  ahora.mover(1_799_999);
  assert.ok(almacen.obtener(creada.codigo));

  ahora.mover(2);
  assert.equal(almacen.obtener(creada.codigo), null);
});

test("un modo inválido no crea la sesión", () => {
  const almacen = new Almacen({ ttl: 1_800_000, ahora: reloj() });
  assert.deepEqual(almacen.crear("1.1.1.1", "otro"), { ok: false, error: "modo" });
});

test("el barrido cierra con 4002, libera contadores y borra", () => {
  const ahora = reloj();
  const almacen = new Almacen({ ttl: 1_800_000, ahora });
  const { codigo } = almacen.crear("1.1.1.1", "fotos");
  const sesion = almacen.obtener(codigo);
  const cierres = [];
  sesion.pc = socket(cierres);
  sesion.emisor = socket(cierres);

  ahora.mover(1_800_001);
  assert.deepEqual(almacen.barrer(ahora()), [codigo]);
  assert.deepEqual(cierres, [4002, 4002]);
  assert.equal(almacen.vivas(), 0);
  assert.equal(almacen.vivasDe("1.1.1.1"), 0);
});

test("el mismo cid reemplaza el socket viejo y conserva el token", () => {
  const almacen = new Almacen({ ttl: 1_800_000, ahora: reloj() });
  const { codigo } = almacen.crear("1.1.1.1", "fotos");
  const sesion = almacen.obtener(codigo);
  const cierres = [];

  const primero = almacen.conectarRol(sesion, "emisor", "cid-a", socket(cierres), T0);
  assert.equal(primero.ok, true);

  const segundo = almacen.conectarRol(sesion, "emisor", "cid-a", socket(cierres), T0 + 1000);
  assert.equal(segundo.ok, true);
  assert.equal(segundo.token, primero.token);
  assert.deepEqual(cierres, [4004]);
});

test("otro cid con el rol vivo recibe 4001", () => {
  const almacen = new Almacen({ ttl: 1_800_000, ahora: reloj() });
  const { codigo } = almacen.crear("1.1.1.1", "fotos");
  const sesion = almacen.obtener(codigo);

  almacen.conectarRol(sesion, "emisor", "cid-a", socket([]), T0);
  sesion.ultimoPong.emisor = T0;

  assert.deepEqual(
    almacen.conectarRol(sesion, "emisor", "cid-b", socket([]), T0 + 1000),
    { ok: false, codigo: 4001, motivo: "ocupado" },
  );
});

test("otro cid reemplaza si el socket viejo no respondió el ping por 60 s", () => {
  const almacen = new Almacen({ ttl: 1_800_000, ahora: reloj() });
  const { codigo } = almacen.crear("1.1.1.1", "fotos");
  const sesion = almacen.obtener(codigo);

  almacen.conectarRol(sesion, "emisor", "cid-a", socket([]), T0);
  sesion.ultimoPong.emisor = T0;

  const nuevo = almacen.conectarRol(sesion, "emisor", "cid-b", socket([]), T0 + 60_001);
  assert.equal(nuevo.ok, true);
});

test("cuenta hasta 20 archivos y no repite el mismo id", () => {
  const almacen = new Almacen({ ttl: 1_800_000, ahora: reloj() });
  const { codigo } = almacen.crear("1.1.1.1", "documentos");
  const sesion = almacen.obtener(codigo);

  for (let i = 0; i < 20; i++) {
    assert.deepEqual(almacen.contarArchivo(sesion, "id-" + i), { ok: true });
  }
  assert.deepEqual(almacen.contarArchivo(sesion, "id-0"), { ok: true });
  assert.deepEqual(almacen.contarArchivo(sesion, "id-20"), { ok: false, error: "limite" });
});

test("crear respeta los límites de sesiones vivas", () => {
  const limites = { ...LIMITES, vivasIp: 2 };
  const almacen = new Almacen({ ttl: 1_800_000, ahora: reloj(), limites });

  assert.equal(almacen.crear("1.1.1.1", "fotos").ok, true);
  assert.equal(almacen.crear("1.1.1.1", "fotos").ok, true);
  assert.deepEqual(almacen.crear("1.1.1.1", "fotos"), { ok: false, error: "capacidad" });
  assert.equal(almacen.vivas(), 2);
});
